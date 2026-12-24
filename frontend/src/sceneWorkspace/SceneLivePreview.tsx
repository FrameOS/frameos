"use client";

import {
  attachKeyboardInput,
  attachPointerInput,
  coerceStateFieldValue,
  describeDeviceLimits,
  deviceLimitsFor,
  devicePresets,
  evaluateShowIf,
  FrameOSPreview,
  panelPalettes,
  sceneEventButtons,
  sceneStateFields,
  stateFieldShowIfValues,
  type FrameOSScene,
  type PanelPaletteKey,
  type BeforeDitherHook,
  type PreviewFileRequest,
  type SceneInfo,
  type StateField,
} from "frameos-wasm";
import { ColorAdjustmentControls } from "../scenes/frame/panels/Assets/ColorAdjustmentControls";
import { applyAssetColors } from "../utils/assetColors/adjust";
import { ditherToPanel, fitToPanel } from "../utils/assetColors/panelLook";
import {
  currentLocation,
  locatedValues,
  locationFieldPair,
  type GeoLocation,
} from "../utils/geolocation";
import {
  defaultAssetColorProfile,
  parseAssetColorProfile,
  profileHasAdjustments,
  serializeAssetColorProfile,
  type AssetColorProfile,
  type RgbTriplet,
} from "../utils/assetColors/profile";
import {
  Camera,
  CircleDollarSign,
  Download,
  FolderOpen,
  House,
  ImageDown,
  KeyRound,
  Loader2,
  MapPin,
  Maximize2,
  Play,
  RectangleHorizontal,
  RectangleVertical,
  RotateCw,
  Settings,
  Upload,
  X,
  Zap,
} from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  embeddedSourceSettingsForScenes,
  gatedServicesForScenes,
  paidServicesForScenes,
  requiredSettingsForScenes,
  type PreviewSettingsGroup,
} from "./lib/preview-settings";
import type { PreviewLogLine } from "./lib/preview-log";
import {
  previewDeviceFor,
  previewDevices,
  previewDeviceSize,
  previewShowsDevice,
} from "./lib/preview-devices";
import {
  isPreviewLayout,
  layoutSettingAppliesAtOnce,
  loadLayoutPreviewScenes,
  loadLayoutStarters,
  parsePreviewLayoutSettings,
  PREVIEW_LAYOUT_SETTINGS_STORAGE_KEY,
  previewLayoutGroups,
  previewLayoutIsDesktop,
  previewLayoutOpensOnHome,
  previewLayouts,
  previewLayoutScene,
  scenesAroundEditedLayout,
  scenesWithPreviewLayout,
  withoutPreviewLayoutSettings,
  withPreviewLayoutSetting,
  wornPreviewLayout,
  wornPreviewLayoutState,
} from "./lib/preview-layouts";
import type { PreviewLayout, PreviewLayoutScene, PreviewLayoutSettings } from "./lib/preview-layouts";
import type { LayoutStarter } from "../generated/layoutStarters";
import { isReauthRequired, reauthHref } from "./lib/reauth-client";
import { selectFieldOptions } from "./lib/select-options";
import { ImageLightbox } from "./ImageLightbox";
import { PreviewAssetsDialog } from "./PreviewAssetsDialog";
import { PreviewLog } from "./PreviewLog";
import { useDragHeight } from "./useDragHeight";
import { sceneWorkspaceHost } from "./lib/host";
import { lanAccessOption } from "./lib/scene-render-check";
import { previewWorkerUrl } from "./lib/preview-worker";
import { expandSceneApps } from "../utils/sceneApp";
import { fieldPlaceholder } from "../utils/services";

type SceneLivePreviewPanelProps = {
  /** The store scene, or null for a scene that is not saved yet (then
   * screenshots cannot go to a gallery). */
  sceneId: string | null;
  /** The editor's current scenes, as last reported by onScenesChanged —
   * what the panel runs. The runtime reloads (debounced) whenever their
   * content changes. */
  scenes: readonly SceneJsonLike[];
  /** The scene selected in the editor — the runtime shows that one. */
  editorSceneId?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  /** Owner-only: shows "Save to images", which uploads the current frame to
   * the scene's image gallery. "Download PNG" is there for everyone. */
  canSaveToGallery?: boolean | undefined;
  /** A screenshot was registered with the server; the workspace adds its
   * digest to the draft's image set (published by Save). */
  onImageRegistered?: ((sha256: string) => void) | undefined;
  /** The account's settings page (where service keys are saved), linked from
   * the credentials hint when a scene needs keys. */
  settingsUrl?: string | undefined;
  /** The size the preview draws at, on mount and after every Resize or
   * rotate: the workspace's AI panel renders at it. */
  onViewportChange?: ((size: { width: number; height: number }) => void) | undefined;
  /** The Device menu's panel to start on (`sensecap-indicator`), with its
   * inks; `width` and `height` should be its size. */
  initialDevice?: string | undefined;
  /** The panel of the frame whose scene this is, null for a full-color one: the
   * preview starts dithered to it, whatever this browser last picked for
   * another scene, and a pick here is not remembered. Undefined: no frame. */
  framePanel?: PanelPaletteKey | null | undefined;
  /** The frame's look is FrameOS Warm (`colors.dither`). */
  warmDither?: boolean | undefined;
  /** The Memory limit's board to start on (`esp32`). */
  initialMemoryDevice?: string | undefined;
  /** The frame's panel diagonal in inches (renderScale.ts `panelInches` of its
   * device), 0 or undefined when unknown: the automatic render scale goes by
   * its density, as on the frame. A device from the Device menu brings its own. */
  panelInches?: number | undefined;
  /** False: the panel neither reads nor writes this browser's remembered
   * preview settings (Dither, Auto apply, the device, Fit photos), so it
   * starts the same for everyone — a workspace embedded in another site's
   * page. */
  rememberSettings?: boolean | undefined;
};

type SceneJsonLike = { id: string } & Record<string, unknown>;

const maxLogLines = 200;
/** Editor edits arrive debounced already; this keeps a burst of them from
 * booting the runtime more than once. */
export const EDITOR_RELOAD_DEBOUNCE_MS = 700;
/** How long a transient notice ("Screenshot downloaded.") stays up. */
export const NOTICE_HIDE_MS = 4000;
/** With "Auto apply" on, a burst of typing in the state form becomes one
 * render: this long after the last keystroke. */
export const AUTO_APPLY_DEBOUNCE_MS = 400;
/** A scene rendering at full speed reports frames and log lines many times
 * a second; the panel batches those into one React update per this long.
 * The first report after a quiet spell goes through at once. */
export const UI_FLUSH_INTERVAL_MS = 200;
/** A layout setting typed or dragged reaches the runtime (which boots again
 * with it) this long after the last change; a checkbox or a menu at once. */
export const LAYOUT_SETTINGS_DEBOUNCE_MS = 400;
/** Where "Auto apply" is remembered between editor sessions (this browser). */
const AUTO_APPLY_STORAGE_KEY = "frameos.preview.autoApply";
/** Whether the runtime's log shows under the picture (this browser): hidden
 * until "Show logs". */
const SHOW_LOGS_STORAGE_KEY = "frameos.preview.showLogs";
/** Where the panel simulation is remembered (this browser). Empty means off;
 * anything else is a panelPalettes key. */
const PANEL_STORAGE_KEY = "frameos.preview.panel";
// What the frame itself does before its dither (docs/asset-color-profiles.md):
// fit the picture into the panel's range, then a colour correction. Both are
// previewed here on the finished frame; remembered per browser.
const FIT_STORAGE_KEY = "frameos.preview.fitPhotos";
const CORRECTION_STORAGE_KEY = "frameos.preview.correction";

function beforeDitherFor(fitPhotos: boolean, correction: AssetColorProfile, warm: boolean): BeforeDitherHook | null {
  const corrects = profileHasAdjustments(correction);
  if (!fitPhotos && !corrects && !warm) {
    return null;
  }
  return (pixels, width, height, colors) => {
    const palette = colors as RgbTriplet[];
    if (fitPhotos) {
      // The frame fits each drawn image; the preview has only the finished
      // frame, so the whole picture stands in for the photo.
      fitToPanel(pixels, width, height, palette, warm);
    }
    if (corrects) {
      applyAssetColors(pixels, correction);
    }
    // FrameOS Warm's dither is not in the frameos-wasm package.
    if (warm) {
      ditherToPanel(pixels, width, height, palette, true);
    }
    return warm;
  };
}
const DEVICE_STORAGE_KEY = "frameos.preview.device";

/** The Layout select's options for these layouts. */
function layoutOptions(layouts: readonly PreviewLayout[]) {
  return layouts.map((layout) => (
    <option key={layout.id} value={layout.id}>
      {layout.name}
    </option>
  ));
}

/** The layout settings this browser remembers; none when storage is blocked. */
function readRememberedLayoutSettings(): PreviewLayoutSettings {
  try {
    return parsePreviewLayoutSettings(window.localStorage.getItem(PREVIEW_LAYOUT_SETTINGS_STORAGE_KEY));
  } catch {
    return {};
  }
}

/** Megabytes with one decimal below 10 — the scale these numbers live at. */
function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
}

/** A refused allocation is often a few kilobytes: "0 MB" said nothing. */
function formatRefusedBytes(bytes: number): string {
  if (bytes >= 100 * 1024) {
    return formatMegabytes(bytes);
  }
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.max(0, Math.round(bytes))} bytes`;
}

/** No layouts to choose among: one value, so the panel's scenes memo keeps its result. */
const NO_LAYOUTS: readonly PreviewLayout[] = [];

/** Which device the memory checkbox turns on first — the tightest one, and
 * the class of frame a scene is most likely to be too heavy for. */
const DEFAULT_DEVICE = "esp32";

/** Which panel the dither checkbox turns on first — the newest colour e-ink,
 * and what the 13.3" boards FrameOS ships for use. */
const DEFAULT_PANEL: PanelPaletteKey = "spectra6";

/** "every 42 ms (about 24 times a second)" for the fast-render prompt. */
export function describeRenderRate(intervalMs: number): string {
  const ms = Math.max(1, Math.round(intervalMs));
  return `every ${ms} ms (about ${formatFps(1000 / ms)} times a second)`;
}

/** "24" / "7.5": whole numbers from 10 up, one decimal below. */
export function formatFps(fps: number): string {
  return fps >= 10 ? Math.round(fps).toString() : fps.toFixed(1).replace(/\.0$/, "");
}

/** How many frames are averaged for the live fps figure. */
export const FPS_WINDOW = 6;

/** Frames per second over the last FPS_WINDOW frame arrival times, or null
 * with fewer than two of them. */
export function measureFps(arrivals: readonly number[]): number | null {
  if (arrivals.length < 2) {
    return null;
  }
  const first = arrivals[0]!;
  const last = arrivals[arrivals.length - 1]!;
  if (last <= first) {
    return null;
  }
  return ((arrivals.length - 1) * 1000) / (last - first);
}
// The pointer over a canvas showing the frame — the panel's own, or the
// lightbox's mirror — goes to the scene as mouseMove / mouseDown / mouseUp,
// what a frame's mouse or touchscreen sends. Through the ref, so a runtime
// that restarted under an open lightbox keeps its pointer.
function forwardPointer(
  canvas: HTMLCanvasElement,
  previewRef: RefObject<FrameOSPreview | null>,
): () => void {
  const detachPointer = attachPointerInput(
    canvas,
    (name, payload) => previewRef.current?.sendEvent(name, payload),
    {
      enabled: () => previewRef.current?.runtimeInfo?.pointerEvents === true,
      inputV2: () => previewRef.current?.runtimeInfo?.inputEvents === true,
    },
  );
  // The keyboard too, while the canvas has the focus (a click on it takes it).
  const detachKeyboard = attachKeyboardInput(
    canvas,
    (name, payload) => previewRef.current?.sendEvent(name, payload),
    {
      enabled: () => previewRef.current?.runtimeInfo?.inputEvents === true,
      onPaste: (text) => previewRef.current?.setClipboard(text),
    },
  );
  return () => {
    detachPointer();
    detachKeyboard();
  };
}

// A scene's "button" is held like the frame's key: down when the pointer (or
// Space / Enter) presses it, up when it lets go, so a scene that listens for
// `down`, `up`, `doublePress`, `triplePress` or `longPress` can be driven from here. The
// pointer is captured, so letting go off the button is still the release.
function heldButtonHandlers(
  previewRef: RefObject<FrameOSPreview | null>,
  label: string | null,
): ButtonHTMLAttributes<HTMLButtonElement> {
  const release = () => previewRef.current?.buttonUp(label);
  const isPressKey = (key: string) => key === " " || key === "Enter";
  return {
    onPointerDown: (event) => {
      if (event.button !== 0) {
        return;
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      previewRef.current?.buttonDown(label);
    },
    onPointerUp: release,
    onPointerCancel: release,
    onLostPointerCapture: release,
    onKeyDown: (event) => {
      if (isPressKey(event.key)) {
        event.preventDefault();
        if (!event.repeat) {
          previewRef.current?.buttonDown(label);
        }
      }
    },
    onKeyUp: (event) => {
      if (isPressKey(event.key)) {
        event.preventDefault();
        release();
      }
    },
    onBlur: release,
  };
}

// Runs a scene in the browser through the frameos-wasm runtime: canvas,
// showIf-aware state fields, event buttons, and logs — no frame needed. The
// runtime assets are copied into /frameos-wasm by scripts/copy-wasm-assets.mjs.
// Rendered as a side column of the scene editor (SceneEditorWorkspace); the
// control surface uses the store's form styling rather than the package's
// own mountFrameOSManager.
export function SceneLivePreviewPanel({
  sceneId,
  scenes: editorScenesProp,
  editorSceneId = null,
  width,
  height,
  canSaveToGallery = false,
  onImageRegistered,
  settingsUrl,
  onViewportChange,
  initialDevice,
  framePanel,
  warmDither = false,
  initialMemoryDevice,
  panelInches: framePanelInches,
  rememberSettings = true,
}: SceneLivePreviewPanelProps) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingShot, setSavingShot] = useState(false);
  // The frame blown up over the page (a click on the canvas). Live: the
  // lightbox shows a canvas the runtime's every frame is mirrored into, so a
  // slideshow or clock keeps moving at full size.
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const lightboxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lightboxPointerDetachRef = useRef<(() => void) | null>(null);

  // A notice ("Screenshot downloaded.") is transient: it goes away on its
  // own, or sooner with its × button.
  useEffect(() => {
    if (notice === null) {
      return;
    }
    const timer = setTimeout(() => setNotice(null), NOTICE_HIDE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  // The editor's scenes, committed to the runtime after a quiet period. The
  // first payload lands at once (nothing is running yet); later ones only
  // when their content actually differs from what runs.
  const [editorScenes, setEditorScenes] = useState<FrameOSScene[] | null>(null);
  // The JSON of what runs — the identity a paid-preview go-ahead is tied to.
  const [editorScenesJson, setEditorScenesJson] = useState("");
  const committedEditorJsonRef = useRef("");
  useEffect(() => {
    const json = JSON.stringify(editorScenesProp);
    if (json === committedEditorJsonRef.current) {
      return;
    }
    const commit = () => {
      committedEditorJsonRef.current = json;
      setEditorScenesJson(json);
      setEditorScenes(editorScenesProp as unknown as FrameOSScene[]);
    };
    if (committedEditorJsonRef.current === "") {
      commit();
      return;
    }
    const timer = setTimeout(commit, EDITOR_RELOAD_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [editorScenesProp]);

  // "Layout": the scene inside any layout before a frame wears it. Null
  // follows the scenes (a frame's scene keeps the layout it wears there);
  // "" is none; an id is that layout on every scene. The starters load with
  // the panel.
  const [layoutStarters, setLayoutStarters] = useState<readonly LayoutStarter[]>([]);
  useEffect(() => {
    let cancelled = false;
    void loadLayoutStarters().then((starters) => {
      if (!cancelled) {
        setLayoutStarters(starters);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const layouts = useMemo(
    () => (editorScenes ? previewLayouts(editorScenes, layoutStarters) : []),
    [editorScenes, layoutStarters],
  );
  const layoutGroups = useMemo(() => previewLayoutGroups(layouts), [layouts]);
  const [layoutChoice, setLayoutChoice] = useState<string | null>(null);
  // The scene being edited is a layout: it runs around the scenes beside it,
  // or around the samples when it has none, never on its own with nothing in
  // its yield (docs/scene-layouts.md "In the preview").
  const editedLayoutId = useMemo(() => {
    const edited = editorScenes?.find((scene) => scene.id === editorSceneId);
    return edited && isPreviewLayout(edited) ? edited.id : null;
  }, [editorScenes, editorSceneId]);
  const [layoutSamples, setLayoutSamples] = useState<readonly PreviewLayoutScene[]>([]);
  useEffect(() => {
    if (!editedLayoutId) {
      return;
    }
    let cancelled = false;
    void loadLayoutPreviewScenes().then((samples) => {
      if (!cancelled) {
        setLayoutSamples(samples as unknown as PreviewLayoutScene[]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [editedLayoutId]);
  // "Layout settings": the layout's fields as tried here, by layout id, over
  // what each scene gives the layout it wears. Remembered per browser (read
  // before the first boot: nothing on the page shows them until the dialog
  // opens). The runtime runs `ranLayoutSettings`, which follows a pause in
  // the typing.
  const [layoutSettings, setLayoutSettings] = useState<PreviewLayoutSettings>(() =>
    rememberSettings ? readRememberedLayoutSettings() : {},
  );
  const [ranLayoutSettings, setRanLayoutSettings] = useState(layoutSettings);
  const [layoutSettingsOpen, setLayoutSettingsOpen] = useState(false);
  useEffect(() => {
    if (ranLayoutSettings === layoutSettings) {
      return;
    }
    const timer = setTimeout(() => setRanLayoutSettings(layoutSettings), LAYOUT_SETTINGS_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [layoutSettings, ranLayoutSettings]);
  // With no choice made the starters do not matter: their load must not boot
  // the runtime again.
  const chosenAmong = layoutChoice === null ? NO_LAYOUTS : layouts;
  // What the runtime runs: the editor's scenes, each wearing the chosen layout
  // (or its own) with the settings tried here.
  const aroundLayout = useMemo(
    () =>
      editorScenes && editedLayoutId
        ? scenesAroundEditedLayout(editorScenes, editedLayoutId, layoutSamples, ranLayoutSettings)
        : null,
    [editorScenes, editedLayoutId, layoutSamples, ranLayoutSettings],
  );
  const scenes = useMemo(
    () =>
      aroundLayout
        ? aroundLayout.scenes
        : editorScenes
          ? scenesWithPreviewLayout(editorScenes, chosenAmong, layoutChoice, ranLayoutSettings)
          : editorScenes,
    [aroundLayout, editorScenes, chosenAmong, layoutChoice, ranLayoutSettings],
  );
  // The layout edited, chosen, or worn. Any of them runs on a windowed host,
  // as on a Pi or an ESP32: that is what lists the scenes for the layout
  // (`app.frame.scenes`). A desktop also runs them side by side.
  const ranLayoutId = editorScenes
    ? editedLayoutId ?? layoutChoice ?? wornPreviewLayout(editorScenes, editorSceneId)
    : "";
  const windowed = Boolean(ranLayoutId);
  const onDesktop = useMemo(
    () => previewLayoutIsDesktop(editorScenes ?? [], layouts, ranLayoutId),
    [editorScenes, layouts, ranLayoutId],
  );
  // A layout with a home of its own opens there, once there are scenes to list.
  const opensOnHomeRef = useRef(false);
  opensOnHomeRef.current =
    Boolean(aroundLayout?.start) && previewLayoutOpensOnHome(editorScenes ?? [], editedLayoutId);
  // The scene the runtime opens on: the one edited, or, for a layout, the
  // first scene wearing it.
  const startSceneRef = useRef<string | null>(null);
  startSceneRef.current = aroundLayout ? aroundLayout.start : (editorSceneId ?? null);
  // A starter runs beside the scenes; it is no scene to pick.
  const addedLayoutIds = useMemo(
    () =>
      new Set(
        layouts
          .filter((layout) => layout.starter !== null && layout.id === layoutChoice)
          .map((layout) => layout.id),
      ),
    [layouts, layoutChoice],
  );

  // The viewport applied to the running preview, and the form values being
  // typed (applied on "Resize").
  const [viewport, setViewport] = useState({
    height: height || 480,
    width: width || 800,
  });
  const [viewportForm, setViewportForm] = useState(viewport);
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;
  useEffect(() => {
    onViewportChangeRef.current?.(viewport);
  }, [viewport]);

  // Bumped by the Restart button; recreates the whole wasm runtime.
  const [restartCount, setRestartCount] = useState(0);
  // The render scale set on the preview's frame page (0: automatic), for the
  // runtime a Restart starts: the running one has it already.
  const frameRenderScaleRef = useRef(0);

  // Render pacing. The runtime throttles every scene to one render per
  // second; a scene asking for more (a 24 fps slideshow) gets to ask the
  // visitor once, and only runs at full speed after "Run at full speed".
  // The answer survives runtime restarts (editor edits, Restart, Resize).
  const [fastMode, setFastMode] = useState(false);
  // The mouse cursor over the picture: the browser's, in the shape the scene
  // asks for (the default), or the frame's own drawn into the picture with
  // the browser's hidden (frameos-wasm's cursor.ts). Survives restarts like
  // fastMode; offered once the runtime says it knows the cursor.
  const [drawnCursor, setDrawnCursor] = useState(false);
  const [cursorKnown, setCursorKnown] = useState(false);
  const [fastRenderRequest, setFastRenderRequest] = useState<{
    intervalMs: number;
    answered: boolean;
  } | null>(null);
  // The rate the runtime actually renders at (last FPS_WINDOW frames),
  // shown on the real-time toggle; arrival times live in a ref, the figure
  // is published with the batched frame status.
  const frameArrivalsRef = useRef<number[]>([]);
  // Upload or Download in the Files scene that came after the tap's gesture
  // ran out: the page asks with a button, whose click opens the picker or
  // saves the file (frameos-wasm's files.ts).
  const [fileRequest, setFileRequest] = useState<PreviewFileRequest | null>(null);
  const [measuredFps, setMeasuredFps] = useState<number | null>(null);

  // The browser asset folder dialog, and the running preview it manages
  // (previewRef is not reactive; this state follows the runtime's life).
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [previewInstance, setPreviewInstance] = useState<FrameOSPreview | null>(null);
  // Bumped when the runtime reports files changed (a scene saved one).
  const [assetsVersion, setAssetsVersion] = useState(0);

  // A screenshot before the runtime's first paint would capture a fully
  // transparent canvas; the button stays disabled until a frame arrives.
  // Reset whenever the runtime restarts (restart, resize, new settings).
  const [hasPaintedFrame, setHasPaintedFrame] = useState(false);

  // App settings (API keys etc.) some scenes need to render. Typed values are
  // kept per flat "group.field" key; "Apply" nests them into the settings
  // object the runtime expects and restarts the preview.
  const [settingsForm, setSettingsForm] = useState<Record<string, string>>({});
  const [appliedSettings, setAppliedSettings] = useState<
    Record<string, Record<string, string>>
  >({});
  // Groups whose keys are saved on the account start collapsed ("using your
  // account's key"); "Use another key" opens that group's fields.
  const [credentialsExpanded, setCredentialsExpanded] = useState<Record<string, boolean>>({});
  // Service keys saved in the account's settings (GET /api/settings), used
  // as the base layer so scenes render without retyping them; anything typed
  // above wins per field. null until the (best-effort) fetch settles — the
  // runtime start waits for it so it doesn't boot keyless and restart.
  const [storedSettings, setStoredSettings] = useState<Record<
    string,
    Record<string, string>
  > | null>(null);
  const requiredSettings = useMemo<PreviewSettingsGroup[]>(
    () => (scenes ? requiredSettingsForScenes(scenes) : []),
    [scenes],
  );

  // A scene that calls a pay-per-request service (OpenAI) never renders on
  // its own: not on open, not after an editor change. "Run preview" gives
  // the go-ahead for the scene content as it is now; the next content change
  // takes it back, so an editor (or AI) edit cannot quietly bill a render.
  // Restart, Resize and new settings keep the go-ahead: they are clicks.
  const paidServices = useMemo(
    () => (scenes ? gatedServicesForScenes(scenes) : []),
    [scenes],
  );
  const [paidRunJson, setPaidRunJson] = useState<string | null>(null);
  const previewGated =
    paidServices.length > 0 && paidRunJson !== editorScenesJson;
  // The gate's two reasons, named apart: a service that bills every request
  // (OpenAI), and a service the scene's own bundled code reads keys for. A
  // scene can have either or both; the copy must not blame OpenAI for an
  // Immich scene.
  const gateReasons = useMemo(() => {
    if (!scenes) {
      return { billed: [] as string[], embedded: [] as string[] };
    }
    const billed = paidServicesForScenes(scenes).map((group) => group.title);
    const embedded = embeddedSourceSettingsForScenes(scenes)
      .map((group) => group.title)
      .filter((title) => !billed.includes(title));
    return { billed, embedded };
  }, [scenes]);

  // "Auto apply": every change in the state form is applied and rendered
  // (debounced) without pressing "Apply & render". Never offered for a paid
  // scene — there every render is a deliberate click. Remembered per browser.
  const [autoApply, setAutoApply] = useState(false);
  useEffect(() => {
    if (!rememberSettings) {
      return;
    }
    try {
      setAutoApply(window.localStorage.getItem(AUTO_APPLY_STORAGE_KEY) === "1");
    } catch {
      // Storage blocked: the checkbox still works for this session.
    }
  }, []);
  function toggleAutoApply(checked: boolean) {
    setAutoApply(checked);
    if (!rememberSettings) {
      return;
    }
    try {
      window.localStorage.setItem(AUTO_APPLY_STORAGE_KEY, checked ? "1" : "0");
    } catch {
      // See above.
    }
  }

  // The runtime's log under the picture: hidden until asked for ("Show
  // logs"), so the picture and what it asks of you are what the panel shows.
  // Remembered per browser, like Auto apply.
  const [showLogs, setShowLogs] = useState(false);
  useEffect(() => {
    if (!rememberSettings) {
      return;
    }
    try {
      setShowLogs(window.localStorage.getItem(SHOW_LOGS_STORAGE_KEY) === "1");
    } catch {
      // Storage blocked: the button still works for this session.
    }
  }, []);
  function chooseShowLogs(shown: boolean) {
    setShowLogs(shown);
    if (!rememberSettings) {
      return;
    }
    try {
      window.localStorage.setItem(SHOW_LOGS_STORAGE_KEY, shown ? "1" : "0");
    } catch {
      // See above.
    }
  }

  // "Dither": show the rendered frame the way an e-ink panel would — the
  // device's own Floyd-Steinberg, to that panel's measured inks or greys.
  // A full-colour preview flatters a scene; six inks is what the frame has.
  // Null is off. Remembered per browser, like Auto apply.
  const [panel, setPanel] = useState<PanelPaletteKey | null>(
    () => framePanel ?? previewDeviceFor(initialDevice)?.panel ?? null,
  );
  const rememberPanel = rememberSettings && framePanel === undefined;
  useEffect(() => {
    if (!rememberPanel) {
      return;
    }
    try {
      const stored = window.localStorage.getItem(PANEL_STORAGE_KEY);
      if (stored && panelPalettes.some((entry) => entry.key === stored)) {
        setPanel(stored as PanelPaletteKey);
      }
    } catch {
      // Storage blocked: the controls still work for this session.
    }
  }, []);
  // Read when the runtime is (re)booted — a Restart, a Resize or an editor
  // edit must come back through the same panel.
  const panelRef = useRef<PanelPaletteKey | null>(panel);
  panelRef.current = panel;
  function choosePanel(next: PanelPaletteKey | null) {
    setPanel(next);
    // The frame on screen is repainted through the new palette; no re-render
    // is needed, it is the same picture.
    previewRef.current?.setPanelPalette(next);
    if (!rememberPanel) {
      return;
    }
    try {
      window.localStorage.setItem(PANEL_STORAGE_KEY, next ?? "");
    } catch {
      // See above.
    }
  }
  // "Fit photos" and the correction sliders: what the frame does to the
  // picture before its dither, shown here the same way (display only).
  const [fitPhotos, setFitPhotos] = useState(true);
  const [correction, setCorrection] = useState<AssetColorProfile>(() => defaultAssetColorProfile());
  const [showCorrection, setShowCorrection] = useState(false);
  useEffect(() => {
    if (!rememberSettings) {
      return;
    }
    try {
      const fit = window.localStorage.getItem(FIT_STORAGE_KEY);
      if (fit !== null) {
        setFitPhotos(fit === "1");
      }
      const stored = window.localStorage.getItem(CORRECTION_STORAGE_KEY);
      const parsed = stored ? parseAssetColorProfile(JSON.parse(stored)) : null;
      if (parsed) {
        setCorrection(parsed);
      }
    } catch {
      // Storage blocked or stale: the controls still work for this session.
    }
  }, []);
  const beforeDitherRef = useRef<BeforeDitherHook | null>(beforeDitherFor(fitPhotos, correction, warmDither));
  useEffect(() => {
    const hook = beforeDitherFor(fitPhotos, correction, warmDither);
    beforeDitherRef.current = hook;
    previewRef.current?.setBeforeDither(hook);
    if (!rememberSettings) {
      return;
    }
    try {
      window.localStorage.setItem(FIT_STORAGE_KEY, fitPhotos ? "1" : "0");
      window.localStorage.setItem(CORRECTION_STORAGE_KEY, serializeAssetColorProfile(correction));
    } catch {
      // See above.
    }
  }, [fitPhotos, correction, warmDither]);

  // "Device": run the runtime under a real device's memory ceiling, so a
  // scene too heavy for that frame fails here instead of on hardware. The
  // ceiling is applied when the runtime boots, so changing it restarts the
  // runtime the way Resize does. Remembered per browser, like Dither.
  const [device, setDevice] = useState<string | null>(() =>
    initialMemoryDevice && devicePresets.some((entry) => entry.key === initialMemoryDevice)
      ? initialMemoryDevice
      : null,
  );
  useEffect(() => {
    if (!rememberSettings) {
      return;
    }
    try {
      const stored = window.localStorage.getItem(DEVICE_STORAGE_KEY);
      if (stored && devicePresets.some((entry) => entry.key === stored)) {
        setDevice(stored);
      }
    } catch {
      // Storage blocked: the control still works for this session.
    }
  }, []);
  const deviceRef = useRef<string | null>(device);
  deviceRef.current = device;
  // What the last render cost, and whether one was refused outright.
  const [deviceMemory, setDeviceMemory] = useState<{
    limitBytes: number;
    peakBytes: number;
  } | null>(null);
  const [outOfMemory, setOutOfMemory] = useState<{
    refusedBytes: number;
    limitBytes: number;
  } | null>(null);
  const deviceLimits = deviceLimitsFor(device, viewport.width, viewport.height);
  function chooseDevice(next: string | null) {
    setDevice(next);
    setDeviceMemory(null);
    setOutOfMemory(null);
    if (rememberSettings) {
      try {
        window.localStorage.setItem(DEVICE_STORAGE_KEY, next ?? "");
      } catch {
        // See above.
      }
    }
    // The ceiling can only be set on a fresh heap; reboot the runtime.
    setRestartCount((count) => count + 1);
  }

  // Runtime plumbing: the canvas the worker paints onto, the live preview
  // handle, and what the runtime has reported so far.
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // The picture's height, once its handle has been dragged (null: fitted).
  const stageRef = useRef<HTMLDivElement | null>(null);
  const { height: stageHeight, handleProps: stageHandle } = useDragHeight(stageRef, {
    least: () => 120,
    mostOfWindow: 0.75,
  });
  const previewRef = useRef<FrameOSPreview | null>(null);
  const [sceneInfo, setSceneInfo] = useState<SceneInfo | null>(null);
  // Which FrameOS version the runtime is. The cloud installs the bundle from
  // a release, so this is the last release's interpreter — a frame on newer
  // or older firmware can render a scene differently.
  const [runtimeVersion, setRuntimeVersion] = useState<string | null>(null);
  // Whether the runtime takes pointer input. The bundle is the last
  // release's: one from before pointer input would hand a scene raw 0..32767
  // coordinates and render on every move, so nothing is forwarded to it.
  const [pointerInput, setPointerInput] = useState(false);
  const [currentSceneId, setCurrentSceneId] = useState<string | null>(null);
  const [runtimeState, setRuntimeState] = useState<Record<string, unknown>>({});
  // State-field values edited in the form, overriding the runtime's reported
  // state until "Apply & render" sends them and the runtime confirms them.
  const [edits, setEdits] = useState<Record<string, unknown>>({});
  // What "Apply & render" last sent, replayed into a freshly booted runtime
  // (an editor reload, Restart, Resize) so the preview keeps showing the
  // values being tried out rather than snapping back to the defaults.
  const appliedStateRef = useRef<Record<string, unknown>>({});
  const [status, setStatus] = useState("");
  // GET /api/settings?reveal=1 is sudo-mode: a session that signed in long
  // ago gets 403 reauth_required. The preview still runs (without the saved
  // keys), and the credentials block says how to get them back.
  const [storedKeysStale, setStoredKeysStale] = useState(false);
  // Runtime output, one entry per line, stamped when it arrived (the
  // runtime's lines carry no time of their own); ids are list keys.
  const [logs, setLogs] = useState<PreviewLogLine[]>([]);
  const logIdRef = useRef(0);
  const fieldIdPrefix = useId();
  const editorSceneIdRef = useRef(editorSceneId);
  editorSceneIdRef.current = editorSceneId;
  useEffect(() => {
    if (storedSettings !== null) {
      return;
    }
    let cancelled = false;
    (async () => {
      const groups: Record<string, Record<string, string>> = {};
      try {
        // reveal=1: the preview runs the scene in THIS browser, so it needs the
        // bytes, not the masked hint GET answers by default. Only a signed-in
        // browser session gets them (app/api/settings/route.ts).
        const response = await sceneWorkspaceHost().fetch(`${sceneWorkspaceHost().settingsUrl}?reveal=1`);
        if (response.status === 403) {
          const payload = (await response.json().catch(() => undefined)) as
            | { error?: string }
            | undefined;
          if (isReauthRequired(response, payload) && !cancelled) {
            setStoredKeysStale(true);
          }
        }
        if (response.ok) {
          // {group: {field: value}} — keep the non-empty string fields; the
          // wasm runtime consumes exactly that shape.
          const data = (await response.json()) as Record<string, unknown>;
          for (const [group, value] of Object.entries(data)) {
            if (!value || typeof value !== "object" || Array.isArray(value)) {
              continue;
            }
            const fields: Record<string, string> = {};
            for (const [field, fieldValue] of Object.entries(value)) {
              if (typeof fieldValue === "string" && fieldValue) {
                fields[field] = fieldValue;
              }
            }
            if (Object.keys(fields).length > 0) {
              groups[group] = fields;
            }
          }
        }
      } catch {
        // Not signed in / no stored keys: the preview still runs, and the
        // form above lets the visitor type keys for this tab.
      }
      if (!cancelled) {
        setStoredSettings(groups);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storedSettings]);

  // Stored account keys under, per-field overrides typed in this tab over.
  const previewSettings = useMemo(() => {
    const merged: Record<string, Record<string, string>> = {};
    for (const [group, fields] of Object.entries(storedSettings ?? {})) {
      merged[group] = { ...fields };
    }
    for (const [group, fields] of Object.entries(appliedSettings)) {
      merged[group] = { ...(merged[group] ?? {}), ...fields };
    }
    return merged;
  }, [storedSettings, appliedSettings]);

  // Boots the runtime (a worker) against the canvas; torn down and recreated
  // whenever the scenes, viewport or settings change, or on Restart.
  useEffect(() => {
    if (!scenes || storedSettings === null || !canvasRef.current || previewGated) {
      return;
    }
    let cancelled = false;
    let preview: FrameOSPreview | null = null;
    setHasPaintedFrame(false);
    setSceneInfo(null);
    setLogs([]);
    frameArrivalsRef.current = [];
    setMeasuredFps(null);
    // A new runtime starts with a clean heap: what the last one ran out of
    // (or measured) is not this one's.
    setOutOfMemory(null);
    setDeviceMemory(null);
    setStatus("Loading FrameOS runtime…");
    // Overrides for fields the reloaded scenes no longer have are dropped;
    // the rest stay in the form (and, once applied, in the runtime).
    const fieldNames = new Set(
      scenes.flatMap((scene) => (scene.fields ?? []).map((field) => field.name)),
    );
    const keepKnown = (values: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(values).filter(([key]) => fieldNames.has(key)));
    setEdits(keepKnown);
    appliedStateRef.current = keepKnown(appliedStateRef.current);
    const replay = appliedStateRef.current;
    // The form shows what the new runtime is given, not the scene's defaults
    // while it boots: a Resize, a rotate or an editor edit kept wiping the
    // values being tried out until the runtime reported them back.
    setRuntimeState(replay);
    // The scene being edited, from the first render on.
    const wanted = startSceneRef.current;
    const startScene =
      wanted !== null && scenes.some((scene) => scene.id === wanted) ? wanted : undefined;
    // Leading-edge throttle: the first line (or frame) after a quiet spell
    // lands at once, a burst collapses into one trailing update.
    const flushes: Record<string, { timer: ReturnType<typeof setTimeout> | null; lastAt: number }> = {};
    const scheduleFlush = (key: string, flush: () => void) => {
      const entry = (flushes[key] ??= { lastAt: 0, timer: null });
      if (entry.timer !== null) {
        return;
      }
      const elapsed = Date.now() - entry.lastAt;
      if (elapsed >= UI_FLUSH_INTERVAL_MS) {
        entry.lastAt = Date.now();
        flush();
        return;
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        entry.lastAt = Date.now();
        flush();
      }, UI_FLUSH_INTERVAL_MS - elapsed);
    };
    let logQueue: PreviewLogLine[] = [];
    const appendLog = (line: string) => {
      if (cancelled) {
        return;
      }
      logQueue.push({ id: logIdRef.current++, line, receivedAt: Date.now() });
      scheduleFlush("log", () => {
        const lines = logQueue;
        logQueue = [];
        if (cancelled || lines.length === 0) {
          return;
        }
        setLogs((previous) => {
          const next = [...previous, ...lines];
          return next.length > maxLogLines ? next.slice(-maxLogLines) : next;
        });
      });
    };
    try {
      preview = new FrameOSPreview({
        canvas: canvasRef.current,
        workerUrl: previewWorkerUrl(),
        width: viewport.width,
        height: viewport.height,
        // The preview's runtime may be a release's that predates `app`
        // (docs/scene-apps.md): a scene that is one app goes as its graph,
        // which every runtime draws the same.
        scenes: expandSceneApps(scenes),
        ...(startScene === undefined ? {} : { sceneId: startScene }),
        // Given to the scene before its first render (an older bundle
        // ignores it, and gets them in onReady instead).
        sceneState: replay,
        settings: previewSettings,
        // The cloud's is the fallback: the runtime fetches URLs client-side
        // first and routes just CORS-blocked origins through it. A backend's
        // frame proxy goes first (host.ts `previewProxyFirst`).
        ...(sceneWorkspaceHost().previewProxyUrl
          ? {
              proxyUrl: sceneWorkspaceHost().previewProxyUrl!,
              proxyFirst: sceneWorkspaceHost().previewProxyFirst,
            }
          : {}),
        ...lanAccessOption(sceneWorkspaceHost().previewLanAccess()),
        fastMode,
        drawnCursor,
        windowed,
        // The frame's own page in the scene settings (the gear by Save, a
        // layout's Control Panel or tray), as on a frame: its layout and that
        // layout's settings, its scale, Restart.
        framePage: true,
        renderScale: frameRenderScaleRef.current,
        round: roundRef.current,
        corners: cornersRef.current,
        panelInches: panelInchesRef.current,
        panelPalette: panelRef.current,
        beforeDither: beforeDitherRef.current,
        deviceLimits: deviceLimitsFor(
          deviceRef.current,
          viewport.width,
          viewport.height
        ),
        onMemory: (usage) => {
          if (!cancelled) {
            setDeviceMemory({
              limitBytes: usage.limitBytes,
              peakBytes: usage.peakBytes,
            });
          }
        },
        onOutOfMemory: (info) => {
          if (!cancelled) {
            setOutOfMemory({
              refusedBytes: info.refusedBytes,
              limitBytes: info.limitBytes,
            });
          }
        },
        onFastRenderRequest: (intervalMs) => {
          if (cancelled) {
            return;
          }
          // A restart re-asks; keep the answer already given.
          setFastRenderRequest((current) => ({
            intervalMs,
            answered: current?.answered ?? false,
          }));
        },
        onAssetsChanged: () => {
          if (!cancelled) {
            setAssetsVersion((version) => version + 1);
          }
        },
        onFileRequest: (request) => {
          if (!cancelled) {
            setFileRequest(request);
          }
        },
        onReady: (info, _assets, runtime) => {
          if (cancelled || !preview) {
            return;
          }
          setSceneInfo(info ?? null);
          setRuntimeVersion(runtime?.version ?? null);
          setPointerInput(runtime?.pointerEvents === true);
          setCursorKnown(runtime?.cursor === true);
          setStatus("");
          // Show the scene being edited, not the default one, when the
          // editor has several (an older bundle may not have started on it).
          if (startScene !== undefined && startScene !== info?.currentSceneId) {
            preview.selectScene(startScene);
            setCurrentSceneId(startScene);
          } else {
            setCurrentSceneId(info?.currentSceneId ?? null);
          }
          if (runtime?.sceneStateSeeded !== true && Object.keys(replay).length > 0) {
            preview.setSceneState(replay);
          }
          if (opensOnHomeRef.current) {
            preview.sendEvent("sceneSwitcher", {});
          }
        },
        onFrame: (frame) => {
          if (cancelled) {
            return;
          }
          setHasPaintedFrame(true);
          // Straight through, not batched: the full-size view should move as
          // soon as the small one does.
          paintLightbox();
          const arrivals = frameArrivalsRef.current;
          arrivals.push(performance.now());
          if (arrivals.length > FPS_WINDOW) {
            arrivals.splice(0, arrivals.length - FPS_WINDOW);
          }
          scheduleFlush("frame", () => {
            if (!cancelled) {
              setStatus(`Rendered ${frame.width}×${frame.height} in ${frame.renderMs} ms`);
              setMeasuredFps(measureFps(frameArrivalsRef.current));
            }
          });
        },
        onState: (state) => {
          if (cancelled) {
            return;
          }
          const reported = state ?? {};
          setRuntimeState(reported);
          // Drop only the edits the runtime has confirmed; anything typed
          // but not yet applied survives a render (or any other state
          // report) instead of being silently reverted.
          setEdits((previous) => {
            const unconfirmed: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(previous)) {
              if (String(reported[key] ?? "") !== String(value ?? "")) {
                unconfirmed[key] = value;
              }
            }
            return unconfirmed;
          });
        },
        onSceneInfo: (info) => {
          if (cancelled) {
            return;
          }
          // The runtime switched by itself (a scene, the switcher, a store
          // preview): the select and the form follow it.
          setSceneInfo(info);
          setEdits({});
          setCurrentSceneId(info.currentSceneId || null);
        },
        onLog: appendLog,
        onSceneEvent: (name, payload) => {
          appendLog(`event: ${name} ${JSON.stringify(payload)}`);
          if (cancelled) {
            return;
          }
          // The frame page's Restart (and a Reboot) start the runtime again,
          // as the Restart button does; a scale set there outlives it.
          if (name === "restart" || name === "reboot") {
            setError(null);
            setRestartCount((count) => count + 1);
          } else if (name === "frameSettings" && typeof payload.renderScale === "number") {
            frameRenderScaleRef.current = payload.renderScale;
          }
        },
        onError: (message) => {
          if (cancelled) {
            return;
          }
          setError(message);
          appendLog(`error: ${message}`);
        },
      });
      previewRef.current = preview;
      setPreviewInstance(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    return () => {
      cancelled = true;
      for (const entry of Object.values(flushes)) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
      }
      preview?.destroy();
      setFileRequest(null);
      if (previewRef.current === preview) {
        previewRef.current = null;
      }
      setPreviewInstance((current) => (current === preview ? null : current));
    };
    // fastMode and drawnCursor reach a running runtime through their setters
    // below; only a fresh runtime reads them from the options, so they are
    // no dependency here.
  }, [scenes, viewport, storedSettings, previewSettings, restartCount, previewGated, windowed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return canvas ? forwardPointer(canvas, previewRef) : undefined;
  }, []);

  function chooseDrawnCursor(drawn: boolean) {
    setDrawnCursor(drawn);
    previewRef.current?.setDrawnCursor(drawn);
  }

  function answerFastRender(enabled: boolean) {
    setFastMode(enabled);
    setFastRenderRequest((current) => (current ? { ...current, answered: true } : current));
    previewRef.current?.setFastMode(enabled);
  }

  // The editor switched scenes while the runtime is up: follow it.
  const runtimeReady = sceneInfo !== null;
  useEffect(() => {
    if (!runtimeReady || !editorSceneId || !scenes?.some((scene) => scene.id === editorSceneId)) {
      return;
    }
    // A layout being edited is shown around a scene, never on its own.
    if (editedLayoutId === editorSceneId) {
      return;
    }
    setCurrentSceneId((current) => {
      if (current !== editorSceneId) {
        previewRef.current?.selectScene(editorSceneId);
      }
      return editorSceneId;
    });
  }, [runtimeReady, editorSceneId, scenes, editedLayoutId]);

  // The scene whose fields the form shows: the runtime's current one, else
  // the default from scenes.json (so the form is there before the worker is).
  const currentScene = useMemo(() => {
    if (!scenes) {
      return undefined;
    }
    const shown = scenes.find((scene) => scene.id === currentSceneId);
    // One the runtime loaded by itself (a store preview) has no fields here.
    if (!shown && currentSceneId && sceneInfo?.scenes?.some((scene) => scene.id === currentSceneId)) {
      return undefined;
    }
    return shown ?? scenes.find((scene) => scene.default) ?? scenes[0];
  }, [scenes, currentSceneId, sceneInfo]);
  const publicFields = useMemo(
    () =>
      // Every scene's last control is its refresh interval, declared or
      // implicit: the same list the frame's own control panel shows.
      sceneStateFields(currentScene).filter(
        (field) => field.access === "public" && field.name,
      ),
    [currentScene],
  );
  const fieldValues = useMemo(
    () => stateFieldShowIfValues(publicFields, runtimeState, edits),
    [publicFields, runtimeState, edits],
  );
  const visibleFields = publicFields.filter((field) =>
    evaluateShowIf(field.showIf, fieldValues, field.name),
  );
  const eventButtons = useMemo(
    () => sceneEventButtons(currentScene),
    [currentScene],
  );

  function editField(field: StateField, value: unknown) {
    setEdits((previous) => ({ ...previous, [field.name]: value }));
  }

  // A scene with latitude and longitude fields gets a locate button on the
  // first of them: the browser's location fills both.
  const locationFields = locationFieldPair(visibleFields);
  function editLocation(location: GeoLocation) {
    if (locationFields) {
      setEdits((previous) => ({ ...previous, ...locatedValues(locationFields, location) }));
    }
  }

  function applyState() {
    const state: Record<string, unknown> = {};
    for (const field of visibleFields) {
      const value =
        field.name in edits ? edits[field.name] : fieldValues[field.name];
      if (value !== undefined) {
        state[field.name] = coerceStateFieldValue(field, value);
      }
    }
    appliedStateRef.current = { ...appliedStateRef.current, ...state };
    previewRef.current?.setSceneState(state);
  }

  // Typed into the form but not sent yet (an applied edit is dropped as
  // soon as the runtime confirms it, see onState).
  const hasUnappliedEdits = Object.entries(edits).some(
    ([key, value]) => String(runtimeState[key] ?? "") !== String(value ?? ""),
  );
  const autoApplyOffered = paidServices.length === 0;
  const autoApplyActive = autoApply && autoApplyOffered;

  // Auto apply: once the typing pauses, send what "Apply & render" would.
  // Keyed on the edits themselves, so the closure applies the latest values;
  // a confirmed edit clears out of `edits` and does not re-trigger.
  useEffect(() => {
    if (!autoApplyActive || !runtimeReady || !hasUnappliedEdits) {
      return;
    }
    const timer = setTimeout(applyState, AUTO_APPLY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // applyState is recreated every render; `edits` is what actually changes.
  }, [autoApplyActive, runtimeReady, hasUnappliedEdits, edits]);

  // Back to the values in the scene: shown in the form at once (as
  // overrides, until the runtime confirms them) and sent to the runtime.
  function resetState() {
    const defaults: Record<string, unknown> = {};
    for (const field of publicFields) {
      const value = coerceStateFieldValue(field, field.value);
      if (value !== undefined && value !== null) {
        defaults[field.name] = value;
      }
    }
    setEdits(defaults);
    appliedStateRef.current = {};
    previewRef.current?.setSceneState(defaults);
  }

  function selectScene(id: string) {
    setEdits({});
    setCurrentSceneId(id);
    previewRef.current?.selectScene(id);
  }

  // A device from the Device menu: its panel's size, in the orientation the
  // preview is in, and its inks (a screen turns the dither off). The menu
  // shows it while the preview stays at its size, Rotate included.
  // (Not the memory limit's `device`: that one is a board's memory, this
  // one a panel.)
  const [panelDeviceKey, setPanelDeviceKey] = useState<string | null>(() => previewDeviceFor(initialDevice)?.key ?? null);
  const panelDevice = previewDeviceFor(panelDeviceKey);
  const shownDeviceKey =
    panelDevice && previewShowsDevice(panelDevice, viewport) ? panelDevice.key : "";
  // A round panel at its size: drawn round, and the runtime told so.
  const round = Boolean(panelDevice?.round) && shownDeviceKey !== "";
  const roundRef = useRef(round);
  // The panel's size for the automatic render scale: the Device menu's at its
  // size, else the frame's. Read when the runtime starts (a device changes the
  // size, which starts it again).
  const panelInchesRef = useRef(0);
  panelInchesRef.current = (shownDeviceKey !== "" ? panelDevice?.inches : framePanelInches) ?? 0;
  useEffect(() => {
    if (roundRef.current !== round) {
      roundRef.current = round;
      previewRef.current?.setRound(round);
    }
  }, [round]);
  // Glass with rounded corners at its size: drawn with them, and the runtime told.
  const corners = shownDeviceKey !== "" ? (panelDevice?.corners ?? 0) : 0;
  const cornersRef = useRef(corners);
  useEffect(() => {
    if (cornersRef.current !== corners) {
      cornersRef.current = corners;
      previewRef.current?.setCorners(corners);
    }
  }, [corners]);
  function choosePanelDevice(key: string) {
    const next = previewDeviceFor(key);
    setPanelDeviceKey(next?.key ?? null);
    if (!next) {
      return;
    }
    const size = previewDeviceSize(next, viewport);
    setViewportForm(size);
    setViewport(size);
    choosePanel(next.panel);
  }

  // Portrait <-> landscape: swaps the two sizes and applies at once (the
  // same as typing them and pressing Resize).
  function rotateViewport() {
    const rotated = { height: viewport.width, width: viewport.height };
    setViewportForm(rotated);
    setViewport(rotated);
  }

  function applySettings() {
    const nested: Record<string, Record<string, string>> = {};
    for (const group of requiredSettings) {
      for (const field of group.fields) {
        const value = settingsForm[field.path.join(".")]?.trim();
        if (value) {
          nested[field.path[0]] = {
            ...nested[field.path[0]],
            [field.path[1]]: value,
          };
        }
      }
    }
    setAppliedSettings(nested);
  }

  // Mirror the preview canvas into the lightbox canvas (when open), over an
  // opaque white ground like the screenshots.
  function paintLightbox() {
    const source = canvasRef.current;
    const target = lightboxCanvasRef.current;
    if (!source || !target) {
      return;
    }
    if (target.width !== source.width || target.height !== source.height) {
      target.width = source.width;
      target.height = source.height;
    }
    const context = target.getContext("2d");
    if (!context) {
      return;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, target.width, target.height);
    context.drawImage(source, 0, 0);
  }

  // The current frame composited over white, or null (with the error set)
  // when there is nothing to capture yet.
  function flattenFrame(): HTMLCanvasElement | null {
    const canvas = canvasRef.current;
    if (!canvas || !hasPaintedFrame) {
      setError(
        "The preview has not rendered a frame yet — wait for the first render before taking a screenshot.",
      );
      return null;
    }
    // Composite over an opaque background before encoding: a canvas can
    // hold transparent pixels, and a transparent PNG makes a blank store
    // tile (same fillRect recipe as frontend's splitScreenThumbnail).
    const flattened = document.createElement("canvas");
    flattened.width = canvas.width;
    flattened.height = canvas.height;
    const context = flattened.getContext("2d");
    if (!context) {
      setError("Could not capture the canvas.");
      return null;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, flattened.width, flattened.height);
    context.drawImage(canvas, 0, 0);
    return flattened;
  }

  /** The current frame as an opaque PNG blob (see flattenFrame). */
  async function captureFrame(): Promise<Blob | null> {
    const flattened = flattenFrame();
    if (!flattened) {
      return null;
    }
    const blob = await new Promise<Blob | null>((resolve) =>
      flattened.toBlob(resolve, "image/png"),
    );
    if (!blob) {
      setError("Could not capture the canvas.");
    }
    return blob;
  }

  function closeLightbox() {
    setLightboxOpen(false);
  }

  function openLightbox() {
    if (!hasPaintedFrame) {
      return;
    }
    setLightboxOpen(true);
  }

  async function downloadScreenshot() {
    setError(null);
    setNotice(null);
    const blob = await captureFrame();
    if (!blob) {
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${sceneId ?? "scene"}-preview.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setNotice("Screenshot downloaded.");
  }

  async function saveScreenshotToGallery() {
    if (sceneId === null) {
      return;
    }
    setSavingShot(true);
    setError(null);
    setNotice(null);
    try {
      const blob = await captureFrame();
      if (!blob) {
        return;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const response = await sceneWorkspaceHost().fetch(`/api/account/scenes/${sceneId}/images`, {
        body: JSON.stringify({ content_base64: btoa(binary) }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const payload = await response.json().catch(() => ({}));
      if (response.ok && typeof payload.image?.sha256 === "string") {
        setNotice("Screenshot added to the scene's images — Save publishes it.");
        onImageRegistered?.(payload.image.sha256 as string);
      } else {
        setError(`Saving screenshot failed: ${payload.error ?? response.status}`);
      }
    } finally {
      setSavingShot(false);
    }
  }

  const runtimeScenes = (sceneInfo?.scenes ?? []).filter((item) => !addedLayoutIds.has(item.id));
  // The Layout select shows the choice made here, else what the scene wears.
  // A layout being edited is the one shown, and its settings are tried here.
  const wantedLayoutId =
    editedLayoutId ?? layoutChoice ?? (editorScenes ? wornPreviewLayout(editorScenes, currentScene?.id) : "");
  const shownLayoutId = layouts.some((layout) => layout.id === wantedLayoutId) ? wantedLayoutId : "";
  const layoutSelectShown = layouts.length > 0 && (!!editedLayoutId || !isPreviewLayout(currentScene));
  // The Layout settings of the layout shown: its fields, the values the scene
  // gives it (a frame's install) and what was set here.
  const shownLayout = layouts.find((layout) => layout.id === shownLayoutId) ?? null;
  const shownLayoutScene =
    shownLayout && editorScenes ? previewLayoutScene(editorScenes, layouts, shownLayout.id) : null;
  const layoutSettingsShown = layoutSelectShown && shownLayoutScene !== null;

  function rememberLayoutSettings(next: PreviewLayoutSettings, atOnce: boolean) {
    setLayoutSettings(next);
    if (atOnce) {
      setRanLayoutSettings(next);
    }
    if (!rememberSettings) {
      return;
    }
    try {
      window.localStorage.setItem(PREVIEW_LAYOUT_SETTINGS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked: the settings still apply for this session.
    }
  }

  function changeLayoutSetting(field: StateField, value: unknown) {
    rememberLayoutSettings(
      withPreviewLayoutSetting(layoutSettings, shownLayoutId, field.name, value),
      layoutSettingAppliesAtOnce(field.type),
    );
  }

  function resetLayoutSettings() {
    rememberLayoutSettings(withoutPreviewLayoutSettings(layoutSettings, shownLayoutId), true);
  }

  // A settings group whose every field is saved on the account is shown as
  // "from your account" until "Use another key"; a group with a missing
  // field, or one typed over, shows its inputs.
  const credentialsFormShown = (group: PreviewSettingsGroup): boolean =>
    credentialsExpanded[group.key] === true ||
    group.fields.some((field) => !storedSettings?.[field.path[0]]?.[field.path[1]]);
  const anyCredentialsFormShown = requiredSettings.some(credentialsFormShown);

  const viewportValid =
    Number.isFinite(viewportForm.width) &&
    Number.isFinite(viewportForm.height) &&
    viewportForm.width >= 64 &&
    viewportForm.height >= 64 &&
    viewportForm.width <= 4096 &&
    viewportForm.height <= 4096;

  return (
    <div className="live-preview-panel stack">
      {storedKeysStale && requiredSettings.length > 0 ? (
        <div className="card preview-settings preview-settings--stale" role="status">
          <h4 className="preview-settings__title">
            <KeyRound aria-hidden size={16} />
            Your saved keys were not loaded
          </h4>
          <p className="copy preview-settings__hint">
            This scene needs {joinNames(requiredSettings.map((group) => group.title))}, and this
            session signed in a while ago. <a href={reauthHref()}>Confirm it is you</a> to use the
            keys saved in your account here, or type keys for this tab in the box below the preview.
          </p>
          {sceneWorkspaceHost().savedKeysSettingsUrl ? (
            <p className="copy preview-settings__hint">
              Would rather not be asked this often?{" "}
              <a href={sceneWorkspaceHost().savedKeysSettingsUrl ?? undefined}>
                Choose how often in your security settings
              </a>
              .
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="live-preview-panel__header stack">
        <div className="live-preview-panel__bar">
        <div className="button-row live-preview-panel__actions">
          <button
            aria-label="Restart"
            className="button button--subtle button--small"
            disabled={previewGated}
            onClick={() => {
              setError(null);
              setRestartCount((count) => count + 1);
            }}
            title={
              previewGated
                ? "Start the preview first"
                : "Restart: reload the wasm FrameOS runtime from scratch"
            }
            type="button"
          >
            <RotateCw aria-hidden size={16} />
          </button>
          <button
            aria-label="Download PNG"
            className="button button--subtle button--small"
            disabled={!hasPaintedFrame}
            onClick={() => void downloadScreenshot()}
            title={
              hasPaintedFrame
                ? "Download a PNG screenshot of the current frame"
                : "Available after the preview renders its first frame"
            }
            type="button"
          >
            <ImageDown aria-hidden size={16} />
          </button>
          <button
            aria-label="Expand"
            className="button button--subtle button--small"
            disabled={!hasPaintedFrame}
            onClick={openLightbox}
            title={
              hasPaintedFrame
                ? "Expand: show the frame over the whole window"
                : "Available after the preview renders its first frame"
            }
            type="button"
          >
            <Maximize2 aria-hidden size={16} />
          </button>
          <button
            className="button button--subtle button--small"
            onClick={() => setAssetsOpen(true)}
            title="Manage the browser-only asset folder the preview mounts at /srv/assets"
            type="button"
          >
            <FolderOpen aria-hidden size={16} />
            Browser assets
          </button>
          {canSaveToGallery && sceneId !== null ? (
            <button
              className="button button--subtle button--small"
              disabled={savingShot || !hasPaintedFrame}
              onClick={() => void saveScreenshotToGallery()}
              title={
                hasPaintedFrame
                  ? "Save the current frame to this scene's images"
                  : "Available after the preview renders its first frame"
              }
              type="button"
            >
              <Camera aria-hidden size={16} />
              {savingShot ? "Saving…" : "Save to images"}
            </button>
          ) : null}
          </div>
        </div>
        {scenes ? (
          // The actions stay in view while a long form scrolls underneath
          // (the sticky header): nothing here re-renders on its own, so
          // "Apply & render" must never be below the fold.
          <div className="button-row live-preview-panel__toolbar">
            {visibleFields.length > 0 ? (
              <>
                {/* The button IS the "unapplied changes" indicator: it
                    lights up when the form has moved ahead of the runtime
                    and drops back to a plain action once it has caught up.
                    A banner here said the same thing and shoved everything
                    below it down the page on every keystroke. */}
                <button
                  className={`button button--small ${
                    hasUnappliedEdits ? "button-primary" : "button--subtle"
                  }`}
                  disabled={!runtimeReady}
                  onClick={applyState}
                  type="button"
                >
                  Apply &amp; render
                </button>
                <button
                  className="button button--subtle button--small"
                  disabled={!runtimeReady}
                  onClick={resetState}
                  title="Back to the values the scene defines"
                  type="button"
                >
                  Reset
                </button>
              </>
            ) : null}
            {/* Custom event nodes as buttons. Listener nodes filter on
                payload values (a "button" listener with label "A" only
                fires for {label: "A"}), so the label rides along in the
                payload, not just as the caption. A "button" is held like
                the frame's key; any other event is sent on the click. */}
            {eventButtons.map((event) => (
              <button
                className="button button--subtle button--small"
                disabled={!runtimeReady}
                key={`${event.keyword}:${event.label ?? ""}`}
                {...(event.keyword === "button"
                  ? heldButtonHandlers(previewRef, event.label)
                  : {
                      onClick: () =>
                        previewRef.current?.sendEvent(
                          event.keyword,
                          event.label ? { label: event.label } : {},
                        ),
                    })}
                type="button"
              >
                {event.label || event.keyword}
              </button>
            ))}
            <button
              className="button button--subtle button--small"
              disabled={!runtimeReady}
              onClick={() => previewRef.current?.render()}
              type="button"
            >
              Render
            </button>
            {visibleFields.length > 0 && autoApplyOffered ? (
              <label
                className="live-preview-panel__auto-apply"
                title="Apply & render as soon as a value below changes"
              >
                <input
                  checked={autoApply}
                  onChange={(event) => toggleAutoApply(event.target.checked)}
                  type="checkbox"
                />
                Auto apply
              </label>
            ) : null}
          </div>
        ) : null}
        {/* The picture is pinned with the rows above it, so it stays in view
            while the log, the settings and the form scroll underneath; its
            handle drags it taller or shorter. */}
        {/* Over the picture, not under it: below, the picture took the eye
            and this went unread. */}
        {fastRenderRequest && !fastRenderRequest.answered ? (
          <div className="notice live-preview__fast" role="status">
            <Zap aria-hidden className="live-preview__fast-icon" size={18} />
            <span className="live-preview__fast-copy">
              This scene wants to render {describeRenderRate(fastRenderRequest.intervalMs)}. The
              preview is holding it to one render per second — let it go at full speed? It keeps your
              browser busy while the editor is open.
            </span>
            <span className="button-row">
              <button
                className="button button-primary button--small"
                onClick={() => answerFastRender(true)}
                type="button"
              >
                Run at full speed
              </button>
              <button
                className="button button--subtle button--small"
                onClick={() => answerFastRender(false)}
                type="button"
              >
                Keep 1 fps
              </button>
            </span>
          </div>
        ) : null}
        <div className="live-preview-panel__picture">
          {previewGated ? (
            <div className="live-preview__gate" role="status">
              {gateReasons.billed.length > 0 ? (
                <CircleDollarSign aria-hidden className="live-preview__gate-icon" size={28} />
              ) : (
                <KeyRound aria-hidden className="live-preview__gate-icon" size={28} />
              )}
              <p className="live-preview__gate-title">
                This preview waits for you to start it
              </p>
              <p className="live-preview__gate-copy">
                {gateReasons.billed.length > 0 && gateReasons.embedded.length > 0
                  ? `This scene calls ${joinNames(gateReasons.billed)}, which bills every request to your key, and brings its own code for ${joinNames(gateReasons.embedded)}, which decides what it sends where with your stored keys.`
                  : gateReasons.billed.length > 0
                    ? `This scene calls ${joinNames(gateReasons.billed)}, which bills every request to your key.`
                    : `This scene brings its own code for ${joinNames(gateReasons.embedded)}, not the app FrameOS ships, and runs it with your stored keys. That code decides what it sends where.`}{" "}
                Nothing renders until you ask for it, and every change to the
                scene needs a fresh go-ahead.
              </p>
              <button
                className="button button-primary"
                onClick={() => {
                  setError(null);
                  setPaidRunJson(editorScenesJson);
                }}
                type="button"
              >
                <Play aria-hidden size={16} />
                Run preview
              </button>
            </div>
          ) : null}
          <div
            className={`live-preview__stage${stageHeight === null ? "" : " live-preview__stage--sized"}`}
            hidden={previewGated}
            ref={stageRef}
            style={stageHeight === null ? undefined : { height: stageHeight }}
          >
            <canvas
              aria-label="Scene preview"
              className={`live-preview__canvas${pointerInput ? " live-preview__canvas--interactive" : ""}${round ? " live-preview__canvas--round" : ""}`}
              height={viewport.height}
              ref={canvasRef}
              role="img"
              style={
                corners > 0
                  ? { borderRadius: `${(corners * 100) / viewport.width}% / ${(corners * 100) / viewport.height}%` }
                  : undefined
              }
              // Focusable: keys go to the scene while the picture has the focus.
              tabIndex={0}
              width={viewport.width}
            />
          </div>
          {previewGated ? null : (
            <div
              aria-label="Resize the preview"
              aria-orientation="horizontal"
              className="live-preview-panel__resize"
              {...stageHandle}
              role="separator"
              tabIndex={0}
              title="Drag to make the preview taller or shorter, double-click to fit it again"
            />
          )}
        </div>
      </div>
      {fileRequest ? (
        <div className="notice live-preview__file-request" role="status">
          {fileRequest.op === "upload" ? (
            <Upload aria-hidden className="live-preview__fast-icon" size={18} />
          ) : (
            <Download aria-hidden className="live-preview__fast-icon" size={18} />
          )}
          <span className="live-preview__fast-copy">
            {fileRequest.op === "upload"
              ? `The scene asks for files from this computer${fileRequest.name ? ` for “${fileRequest.name}”` : ""}. They stay in this browser's preview folder.`
              : `The scene asks to save “${fileRequest.name}” to this computer.`}
          </span>
          <span className="button-row">
            <button
              className="button button-primary button--small"
              onClick={() => previewRef.current?.answerFileRequest()}
              type="button"
            >
              {fileRequest.op === "upload" ? "Choose files" : "Save"}
            </button>
            <button
              className="button button--subtle button--small"
              onClick={() => previewRef.current?.cancelFileRequest()}
              type="button"
            >
              Cancel
            </button>
          </span>
        </div>
      ) : null}
      {fastRenderRequest?.answered ? (
        <label
          className="live-preview-panel__auto-apply live-preview__fast-toggle"
          title="Let the scene render as often as it asks instead of once per second"
        >
          <input
            checked={fastMode}
            onChange={(event) => answerFastRender(event.target.checked)}
            type="checkbox"
          />
          Real-time rendering
          {fastMode && measuredFps !== null
            ? ` · ${formatFps(measuredFps)} fps`
            : ` (the scene asks for ~${formatFps(1000 / Math.max(1, fastRenderRequest.intervalMs))} fps)`}
        </label>
      ) : null}
      {/* With a layout: the frame's own ways home and to the settings, which are
          swipes and keys on a frame and nothing here. Then the log's button, and
          the frame's cursor beside it where there is room. */}
      <div className="live-preview__toggles">
        {windowed ? (
          <>
            <button
              className="button button--subtle button--small"
              disabled={!runtimeReady}
              onClick={() => previewRef.current?.sendEvent("sceneSwitcher", { home: true, stay: true })}
              title="Every scene, as the layout shows them. On a frame: swipe up from the bottom, or the Home key"
              type="button"
            >
              <House aria-hidden size={16} />
              Home
            </button>
            <button
              className="button button--subtle button--small"
              disabled={!runtimeReady}
              onClick={() => previewRef.current?.sendEvent("sceneSettings", {})}
              title="The scene's settings on the frame's own screen; press again to go back. On a frame: swipe down from the top"
              type="button"
            >
              <Settings aria-hidden size={16} />
              Scene settings
            </button>
          </>
        ) : null}
        <button
          aria-expanded={showLogs}
          className="button button--subtle button--small"
          onClick={() => chooseShowLogs(!showLogs)}
          type="button"
        >
          {showLogs ? "Hide logs" : "Show logs"}
        </button>
        {pointerInput && cursorKnown ? (
          <label
            className="live-preview-panel__auto-apply live-preview__cursor-toggle"
            title="Draw the frame's own mouse cursor over the picture, as a frame with a mouse shows it, instead of the browser's"
          >
            <input
              checked={drawnCursor}
              onChange={(event) => chooseDrawnCursor(event.target.checked)}
              type="checkbox"
            />
            The frame's mouse cursor
          </label>
        ) : null}
      </div>
      <div className="live-preview">
        {/* Right under the picture: what the runtime says about it, when asked. */}
        {showLogs ? <PreviewLog lines={logs} /> : null}
        <div
          className={`live-preview__status${error ? " live-preview__status--error" : ""}`}
        >
          <span>
            {scenes === null ? "Loading the scene…" : previewGated ? "" : status}
          </span>
          {runtimeVersion ? (
            <span
              className="live-preview__runtime"
              title="The FrameOS version this preview renders with. Frames render with their own firmware; a scene can look different on a frame running another version."
            >
              runtime {runtimeVersion}
            </span>
          ) : null}
        </div>
      </div>
      {error ? (
        <p className="notice notice-error notice--dismissible" role="alert">
          <span>{error}</span>
          <button
            aria-label="Dismiss"
            className="notice__dismiss"
            onClick={() => setError(null)}
            type="button"
          >
            <X aria-hidden size={14} />
          </button>
        </p>
      ) : null}
      {notice ? (
        <p className="notice notice--dismissible" role="status">
          <span>{notice}</span>
          <button
            aria-label="Dismiss"
            className="notice__dismiss"
            onClick={() => setNotice(null)}
            type="button"
          >
            <X aria-hidden size={14} />
          </button>
        </p>
      ) : null}
      <div className="viewport-controls viewport-controls--device">
        <label className="viewport-controls__label" htmlFor={`${fieldIdPrefix}-device`}>
          Device
        </label>
        <select
          className="viewport-controls__select viewport-controls__select--device"
          id={`${fieldIdPrefix}-device`}
          onChange={(event) => choosePanelDevice(event.target.value)}
          title="Resize the preview to a device's panel and dither it to that panel's colors"
          value={shownDeviceKey}
        >
          <option value="">Custom size</option>
          {(["E-paper", "Screens"] as const).map((group) => (
            <optgroup key={group} label={group}>
              {previewDevices
                .filter((entry) => entry.group === group)
                .map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.label} ({entry.width}×{entry.height})
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </div>
      {layoutSelectShown ? (
        <div className="viewport-controls viewport-controls--device">
          <label className="viewport-controls__label" htmlFor={`${fieldIdPrefix}-layout`}>
            Layout
          </label>
          <select
            className="viewport-controls__select viewport-controls__select--device"
            disabled={!!editedLayoutId}
            id={`${fieldIdPrefix}-layout`}
            onChange={(event) => setLayoutChoice(event.target.value)}
            title={
              editedLayoutId
                ? "The layout being edited, around the scenes beside it (or samples)"
                : "Show the scene inside a layout, as a frame wearing one draws it"
            }
            value={shownLayoutId}
          >
            <option value="">No layout</option>
            {layoutGroups.length > 1
              ? layoutGroups.map((group) => (
                  <optgroup key={group.kind} label={group.title}>
                    {layoutOptions(group.items)}
                  </optgroup>
                ))
              : layoutOptions(layouts)}
          </select>
          {layoutSettingsShown ? (
            <button
              aria-label="Layout settings"
              className="button button--subtle button--small"
              onClick={() => setLayoutSettingsOpen(true)}
              title="Layout settings: try the layout's own settings in this preview"
              type="button"
            >
              <Settings aria-hidden size={16} />
              Settings
            </button>
          ) : null}
        </div>
      ) : null}
      {layoutSettingsOpen && layoutSettingsShown && shownLayout && shownLayoutScene ? (
        <PreviewLayoutSettingsDialog
          // Inside the workspace's root where there is one (a backend's page
          // scopes the dialog's styles to it), else over the whole page.
          container={canvasRef.current?.closest(".frameos-scene-workspace") ?? document.body}
          idPrefix={`${fieldIdPrefix}-layout-setting`}
          layoutScene={shownLayoutScene}
          name={shownLayout.name}
          onChange={changeLayoutSetting}
          onClose={() => setLayoutSettingsOpen(false)}
          onReset={resetLayoutSettings}
          remembered={rememberSettings}
          setValues={layoutSettings[shownLayoutId] ?? {}}
          wornState={
            editorScenes ? wornPreviewLayoutState(editorScenes, currentScene?.id, shownLayoutId) : {}
          }
        />
      ) : null}
      <div className="viewport-controls">
        <label className="viewport-controls__label" htmlFor={`${fieldIdPrefix}-width`}>
          Resolution
        </label>
        <input
          className="viewport-controls__input"
          id={`${fieldIdPrefix}-width`}
          min={64}
          max={4096}
          onChange={(event) =>
            setViewportForm((form) => ({
              ...form,
              width: Number(event.target.value),
            }))
          }
          type="number"
          value={viewportForm.width}
        />
        ×
        <input
          aria-label="Viewport height"
          className="viewport-controls__input"
          min={64}
          max={4096}
          onChange={(event) =>
            setViewportForm((form) => ({
              ...form,
              height: Number(event.target.value),
            }))
          }
          type="number"
          value={viewportForm.height}
        />
        <button
          className="button button--subtle button--small"
          disabled={
            !viewportValid ||
            (viewportForm.width === viewport.width &&
              viewportForm.height === viewport.height)
          }
          onClick={() => setViewport(viewportForm)}
          type="button"
        >
          Resize
        </button>
        <button
          aria-label="Rotate"
          className="button button--subtle button--small"
          onClick={rotateViewport}
          title="Swap width and height"
          type="button"
        >
          {/* The orientation you would switch to. */}
          {viewport.width >= viewport.height ? (
            <RectangleVertical aria-hidden size={16} />
          ) : (
            <RectangleHorizontal aria-hidden size={16} />
          )}
          Rotate
        </button>
      </div>
      {/* What the panel would make of this picture. The preview otherwise
          shows full colour on a backlit screen — flattering, and nothing
          like six inks on paper. */}
      <div className="viewport-controls">
        <label className="viewport-controls__toggle">
          <input
            checked={panel !== null}
            onChange={(event) => choosePanel(event.target.checked ? DEFAULT_PANEL : null)}
            type="checkbox"
          />
          Dither
        </label>
        <select
          aria-label="Panel to simulate"
          className="viewport-controls__select"
          disabled={panel === null}
          onChange={(event) => choosePanel(event.target.value as PanelPaletteKey)}
          value={panel ?? DEFAULT_PANEL}
        >
          {panelPalettes.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.label}
            </option>
          ))}
        </select>
        {/* What the frame does before its dither: fit the picture into the
            panel's range (on by default on the frame too) and the frame-wide
            correction. Both display only, both only while dithering. */}
        <label className="viewport-controls__toggle" title="Auto colour correction, as the frame does it before dithering: the picture's black and white points are moved into the range the panel can show. Nothing is resized.">
          <input
            checked={fitPhotos}
            disabled={panel === null}
            onChange={(event) => setFitPhotos(event.target.checked)}
            type="checkbox"
          />
          Auto colours
        </label>
        <button
          aria-expanded={showCorrection}
          className="button button--subtle button--small"
          disabled={panel === null}
          onClick={() => setShowCorrection((open) => !open)}
          type="button"
        >
          {profileHasAdjustments(correction) ? "Fine tuning (on)" : "Fine tuning"}
        </button>
      </div>
      {showCorrection && panel !== null ? (
        <div className="viewport-controls viewport-controls--correction">
          <ColorAdjustmentControls profile={correction} onChange={setCorrection} />
          <button
            className="button button--subtle button--small"
            disabled={!profileHasAdjustments(correction)}
            onClick={() => setCorrection(defaultAssetColorProfile())}
            type="button"
          >
            Reset fine tuning
          </button>
        </div>
      ) : null}
      {/* "Memory limit": a browser has gigabytes and a frame has a few
          megabytes, and until now that difference only showed up on the
          device. Off by default — a preview that runs out of memory is a
          thing you go looking for. */}
      <div className="viewport-controls">
        <label className="viewport-controls__toggle">
          <input
            checked={device !== null}
            onChange={(event) =>
              chooseDevice(event.target.checked ? DEFAULT_DEVICE : null)
            }
            type="checkbox"
          />
          Memory limit
        </label>
        <select
          aria-label="Device to simulate"
          className="viewport-controls__select"
          disabled={device === null}
          onChange={(event) => chooseDevice(event.target.value)}
          title={
            deviceLimits
              ? describeDeviceLimits(deviceLimits)
              : "Renders with the browser's own memory."
          }
          value={device ?? DEFAULT_DEVICE}
        >
          {devicePresets.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.label}
            </option>
          ))}
        </select>
        {deviceMemory && deviceMemory.limitBytes > 0 && !outOfMemory ? (
          // Reported in the device's own bytes, so they line up with what the
          // frame's logs say: the preview's extra canvas cost comes back off
          // both numbers (see previewOverheadBytes).
          <span className="viewport-controls__hint">
            peak{" "}
            {formatMegabytes(
              deviceMemory.peakBytes - (deviceLimits?.previewOverheadBytes ?? 0)
            )}{" "}
            of{" "}
            {formatMegabytes(
              deviceMemory.limitBytes - (deviceLimits?.previewOverheadBytes ?? 0)
            )}
          </span>
        ) : null}
      </div>
      {outOfMemory ? (
        <div className="preview-notice preview-notice--error" role="status">
          <strong>Out of memory on the simulated device.</strong>{" "}
          {outOfMemory.refusedBytes > 0
            ? `The render asked for ${formatRefusedBytes(outOfMemory.refusedBytes)} more`
            : "The render asked for more memory"}{" "}
          with{" "}
          {formatMegabytes(
            outOfMemory.limitBytes - (deviceLimits?.previewOverheadBytes ?? 0)
          )}{" "}
          usable and could not get it, so this would fail on that frame.{" "}
          {onDesktop
            ? "On a desktop every open window runs its scene beside the others: close a window before opening another, or try the device with more memory. "
            : null}
          The preview stops here and starts again when the scene or the size
          changes.{" "}
          <button
            className="button button--subtle button--small"
            onClick={() => {
              setError(null);
              setRestartCount((count) => count + 1);
            }}
            type="button"
          >
            Restart
          </button>
        </div>
      ) : null}
      {assetsOpen ? (
        <PreviewAssetsDialog
          assetsVersion={assetsVersion}
          onClose={() => setAssetsOpen(false)}
          preview={previewInstance}
        />
      ) : null}
      {lightboxOpen ? (
        <ImageLightbox
          alt="The rendered frame"
          height={viewport.height}
          label="Preview frame"
          liveCanvasRef={(canvas) => {
            lightboxPointerDetachRef.current?.();
            lightboxPointerDetachRef.current = canvas ? forwardPointer(canvas, previewRef) : null;
            lightboxCanvasRef.current = canvas;
            // First paint on mount; every later frame repaints via onFrame.
            paintLightbox();
          }}
          onClose={closeLightbox}
          width={viewport.width}
        />
      ) : null}
      {requiredSettings.length > 0 ? (
        <div className="card preview-settings">
          <h4 className="preview-settings__title">
            <KeyRound aria-hidden size={16} />
            {anyCredentialsFormShown
              ? "This scene uses services that need credentials"
              : "This scene uses keys saved in your account"}
          </h4>
          {anyCredentialsFormShown ? (
            <p className="copy preview-settings__hint">
              Keys saved in your{" "}
              {settingsUrl ? (
                <a href={settingsUrl} rel="noreferrer" target="_blank">
                  account settings
                </a>
              ) : (
                "account settings"
              )}{" "}
              are applied automatically. Anything typed here stays in this
              browser tab and is used only by the preview.
            </p>
          ) : null}
          {requiredSettings.map((group) =>
            credentialsFormShown(group) ? (
              <div className="preview-settings__group" key={group.key}>
                <span className="preview-settings__group-title">{group.title}</span>
                {group.fields.map((field) => {
                  const formKey = field.path.join(".");
                  return (
                    <label className="preview-settings__field" key={formKey}>
                      <span>{field.label}</span>
                      <input
                        autoComplete="off"
                        className="preview-settings__input"
                        onChange={(event) =>
                          setSettingsForm((form) => ({
                            ...form,
                            [formKey]: event.target.value,
                          }))
                        }
                        type={field.secret ? "password" : "text"}
                        value={settingsForm[formKey] ?? ""}
                      />
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="preview-settings__group preview-settings__group--stored" key={group.key}>
                <span className="preview-settings__stored">
                  <span className="preview-settings__group-title">{group.title}</span>
                  {" · "}
                  {joinNames(group.fields.map((field) => field.label))} from your account
                </span>
                <button
                  className="button button--subtle button--small"
                  onClick={() =>
                    setCredentialsExpanded((current) => ({ ...current, [group.key]: true }))
                  }
                  title={`Type a different ${group.title} key for this preview only`}
                  type="button"
                >
                  Use another key
                </button>
              </div>
            ),
          )}
          {anyCredentialsFormShown ? (
            <button
              className="button button--small"
              onClick={applySettings}
              type="button"
            >
              Apply &amp; reload preview
            </button>
          ) : null}
        </div>
      ) : null}
      {scenes ? (
        <div className="live-preview">
          <div className="live-preview__form">
            {runtimeScenes.length > 1 ? (
              <div className="live-preview__field">
                <label
                  className="live-preview__label"
                  htmlFor={`${fieldIdPrefix}-scene`}
                >
                  Scene
                </label>
                <select
                  className="live-preview__control"
                  id={`${fieldIdPrefix}-scene`}
                  onChange={(event) => selectScene(event.target.value)}
                  value={currentSceneId ?? ""}
                >
                  {runtimeScenes.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name || item.id}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            {visibleFields.map((field) => (
              <StateFieldRow
                field={field}
                id={`${fieldIdPrefix}-${field.name}`}
                key={field.name}
                onChange={(value) => editField(field, value)}
                onLocate={field.name === locationFields?.first ? editLocation : undefined}
                value={
                  field.name in edits ? edits[field.name] : fieldValues[field.name]
                }
              />
            ))}
          </div>
        </div>
      ) : null}
      <p className="copy live-preview-panel__footnote">
        Runs in your browser via WebAssembly. Scenes that fetch external data or use device-only
        apps may render incompletely.
      </p>
    </div>
  );
}

// "OpenAI" / "OpenAI and Immich" / "OpenAI, Immich and X".
function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names[0] ?? "a paid service";
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function textValue(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function jsonFieldText(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isValidJson(text: string): boolean {
  if (text.trim() === "") {
    return true;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// "#rgb" / "#rrggbb" (case-insensitive) → "#rrggbb"; anything else null. The
// swatch input only accepts the long form, so names and rgba() stay text-only.
export function normalizeHexColor(text: string): string | null {
  const trimmed = text.trim();
  const long = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (long) {
    return `#${long[1]!.toLowerCase()}`;
  }
  const short = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (short) {
    return `#${short[1]!
      .toLowerCase()
      .split("")
      .map((digit) => digit + digit)
      .join("")}`;
  }
  return null;
}

type PreviewLayoutSettingsDialogProps = {
  /** Where the dialog is put (see the panel). */
  container: Element;
  idPrefix: string;
  layoutScene: PreviewLayoutScene;
  name: string;
  /** What the scene gives the layout (a frame's install), under `setValues`. */
  wornState: Record<string, unknown>;
  /** What was set here. */
  setValues: Record<string, unknown>;
  /** Whether this browser keeps them (the panel's rememberSettings). */
  remembered: boolean;
  onChange: (field: StateField, value: unknown) => void;
  onReset: () => void;
  onClose: () => void;
};

// The Layout settings: the layout's public fields, the same rows as the
// scene's form below the preview. Every change goes to the preview;
// nothing reaches a frame or the scene.
function PreviewLayoutSettingsDialog({
  container,
  idPrefix,
  layoutScene,
  name,
  wornState,
  setValues,
  remembered,
  onChange,
  onReset,
  onClose,
}: PreviewLayoutSettingsDialogProps) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const publicFields = sceneStateFields(layoutScene as unknown as FrameOSScene).filter(
    (field) => field.access === "public" && field.name,
  );
  const values = stateFieldShowIfValues(publicFields, wornState, setValues);
  const fields = publicFields.filter((field) => evaluateShowIf(field.showIf, values, field.name));
  const title = `Layout settings: ${name}`;

  return createPortal(
    <div aria-label={title} aria-modal className="dialog" onClick={onClose} role="dialog">
      <div
        className="dialog__panel layout-settings-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog__head">
          <h2>{title}</h2>
          <button aria-label="Close" className="dialog__close" onClick={onClose} type="button">
            <X aria-hidden size={16} />
          </button>
        </div>
        <p className="copy layout-settings-dialog__intro">
          {remembered
            ? "These change the preview only. This browser remembers them for this layout."
            : "These change the preview only."}
        </p>
        {fields.length === 0 ? (
          <p className="copy layout-settings-dialog__intro">This layout has no settings to change.</p>
        ) : (
          <div className="live-preview__form">
            {fields.map((field) => (
              <StateFieldRow
                field={field}
                id={`${idPrefix}-${field.name}`}
                key={field.name}
                onChange={(value) => onChange(field, value)}
                value={field.name in setValues ? setValues[field.name] : values[field.name]}
              />
            ))}
          </div>
        )}
        <div className="button-row layout-settings-dialog__actions">
          <button
            className="button button--subtle button--small"
            disabled={Object.keys(setValues).length === 0}
            onClick={onReset}
            title="Back to the values the layout and the scene give it"
            type="button"
          >
            Reset
          </button>
          <button className="button button-primary button--small" onClick={onClose} type="button">
            Done
          </button>
        </div>
      </div>
    </div>,
    container,
  );
}

type StateFieldRowProps = {
  field: StateField;
  id: string;
  value: unknown;
  onChange: (value: unknown) => void;
  /** The first of the scene's latitude and longitude fields: a locate
   * button at the input's end. */
  onLocate?: ((location: GeoLocation) => void) | undefined;
};

// The input with a square "use my location" button at its end. The
// browser asks for permission the first time.
function LocateControl({
  children,
  onLocate,
}: {
  children: ReactNode;
  onLocate: (location: GeoLocation) => void;
}) {
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function locate() {
    setLocating(true);
    setError(null);
    try {
      onLocate(await currentLocation());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLocating(false);
    }
  }

  return (
    <div className="live-preview__locate">
      <div className="live-preview__locate-row">
        {children}
        <button
          aria-label="Use my location"
          className="live-preview__locate-button"
          disabled={locating}
          onClick={() => void locate()}
          title="Use my location: set the latitude and longitude to where this device is"
          type="button"
        >
          {locating ? (
            <Loader2 aria-hidden className="live-preview__locate-spin" size={16} />
          ) : (
            <MapPin aria-hidden size={16} />
          )}
        </button>
      </div>
      {error ? (
        <span className="live-preview__locate-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

// One row of the state form: a label and the control for the field's type.
// Textareas (text, json) take the full width with the label above.
function StateFieldRow({ field, id, value, onChange, onLocate }: StateFieldRowProps) {
  const label = field.label || field.name;
  const type = field.type ?? "string";

  if (type === "json" || type === "text") {
    const text = type === "json" ? jsonFieldText(value) : textValue(value);
    const invalid = type === "json" && !isValidJson(text);
    return (
      <div className="live-preview__field live-preview__field--wide">
        <label className="live-preview__label" htmlFor={id}>
          {label}
        </label>
        <textarea
          aria-invalid={invalid || undefined}
          className={`live-preview__control live-preview__textarea${
            type === "json" ? " live-preview__textarea--code" : ""
          }${invalid ? " live-preview__control--invalid" : ""}`}
          id={id}
          onChange={(event) => onChange(event.target.value)}
          rows={type === "json" ? 8 : 3}
          spellCheck={type === "json" ? false : undefined}
          value={text}
        />
      </div>
    );
  }

  let control: ReactNode;
  if (type === "boolean") {
    const checked = value === true || value === "true";
    control = (
      <div className="live-preview__checkbox-row">
        <input
          checked={checked}
          className="live-preview__checkbox"
          id={id}
          onChange={(event) => onChange(event.target.checked)}
          type="checkbox"
        />
        <label className="live-preview__checkbox-label" htmlFor={id}>
          {checked ? "Yes" : "No"}
        </label>
      </div>
    );
  } else if (type === "select" || type === "font") {
    const options = selectFieldOptions(field.options);
    const current = textValue(value);
    control = (
      <select
        className="live-preview__control"
        id={id}
        onChange={(event) => onChange(event.target.value)}
        value={current}
      >
        {options.some((option) => option.value === current) ? null : (
          <option value={current}>{current || "—"}</option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  } else if (type === "color") {
    // Swatch and hex text stay in sync: both edit the same value; the swatch
    // shows the last valid colour when the text is mid-edit or not a hex.
    const text = textValue(value);
    const hex = normalizeHexColor(text);
    control = (
      <div className="live-preview__color">
        <input
          aria-label={`${label} swatch`}
          className="live-preview__swatch"
          onChange={(event) => onChange(event.target.value)}
          type="color"
          value={hex ?? "#000000"}
        />
        <input
          autoComplete="off"
          className="live-preview__control live-preview__hex"
          id={id}
          onChange={(event) => onChange(event.target.value)}
          placeholder="#rrggbb"
          spellCheck={false}
          type="text"
          value={text}
        />
      </div>
    );
  } else {
    control = (
      <input
        className="live-preview__control"
        id={id}
        onChange={(event) => onChange(event.target.value)}
        placeholder={fieldPlaceholder(field)}
        step={type === "float" ? "any" : type === "integer" ? 1 : undefined}
        type={
          type === "integer" || type === "float"
            ? "number"
            : type === "date"
              ? "date"
              : "text"
        }
        value={textValue(value)}
      />
    );
  }

  return (
    <div className="live-preview__field">
      {type === "boolean" ? (
        <span className="live-preview__label">{label}</span>
      ) : (
        <label className="live-preview__label" htmlFor={id}>
          {label}
        </label>
      )}
      {onLocate ? <LocateControl onLocate={onLocate}>{control}</LocateControl> : control}
    </div>
  );
}
