import type { AppConfig, AppConfigField, AppConfigFieldType, MarkdownField } from '../types'
import { appContextMembers, eventTypeDeclarations } from './eventsContract.gen'
import { appInterfaceDeclarations, frameosDeclarations, globalDeclarations } from './frameosApi.gen'
import { selectFieldValues } from './selectOptions'

const fieldTypeToTsType: Record<AppConfigFieldType, string> = {
  string: 'string',
  text: 'string',
  float: 'number',
  integer: 'number',
  boolean: 'boolean',
  color: 'string',
  date: 'string',
  json: 'any',
  node: 'number',
  scene: 'string',
  image: 'any',
  font: 'string',
  path: 'string',
  select: 'string',
}

function isAppConfigField(field: AppConfigField | MarkdownField): field is AppConfigField {
  return 'name' in field
}

function propertyName(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
}

function literalString(value: string): string {
  return JSON.stringify(value)
}

function fieldTsType(field: AppConfigField): string {
  if (field.type === 'select') {
    const values = selectFieldValues(field.options)
    if (values.length > 0) {
      return values.map(literalString).join(' | ')
    }
  }
  return fieldTypeToTsType[field.type] ?? 'any'
}

function optionalMarker(field: AppConfigField): string {
  return field.required || field.value !== undefined ? '' : '?'
}

/**
 * What a JS app is type-checked against in the editor, with this app's config.json fields as app.config. `app`,
 * `frameos` and the globals beside it are described in docs/frameos-api.json (frameosApi.gen.ts, written by
 * frameos/tools/generate_frameos_api.py); the types they name are written here, the events and the context come
 * from the events contract.
 */
export function buildAppTypeDeclarations(config: Partial<AppConfig> | null | undefined): string {
  const fieldNames = new Set<string>()
  const fields = (config?.fields ?? []).filter(isAppConfigField).filter((field) => {
    if (fieldNames.has(field.name)) {
      return false
    }
    fieldNames.add(field.name)
    return true
  })
  const configFields =
    fields.length > 0
      ? fields
          .map((field) => `  ${propertyName(field.name)}${optionalMarker(field)}: ${fieldTsType(field)};`)
          .join('\n')
      : '  [key: string]: any;'

  return `type FrameOSJson = null | boolean | number | string | FrameOSJson[] | { [key: string]: FrameOSJson };

interface FrameOSAppConfig {
${configFields}
}

interface FrameOSImageSpec {
  width?: number;
  height?: number;
  color?: string;
  opacity?: number;
  svg?: string;
  dataUrl?: string;
  base64?: string;
  [key: string]: any;
}

interface FrameOSImageRef {
  __frameosType: "imageRef";
  id: number;
  width: number;
  height: number;
}
/** What frameos.text draws: the text and how it is set. */
interface FrameOSTextOptions {
  text: string;
  box?: [number, number, number, number];
  /** "center" (the default), "left" or "right". */
  position?: string;
  /** "middle" (the default), "top" or "bottom". */
  vAlign?: string;
  fontSize?: number;
  fontColor?: string;
  /** A font file's name in the frame's assets; the frame's own font without one. */
  font?: string;
  padding?: number;
  borderColor?: string;
  borderWidth?: number;
  offsetX?: number;
  offsetY?: number;
  overflow?: "fit-bounds" | "visible";
  richText?: "disabled" | "basic-caret";
}
/** What frameos.canvas returns: an image ref an img's src takes, that frameos.draw and frameos.clear draw into. */
interface FrameOSCanvasRef extends FrameOSImageRef {
  canvas: string;
  version: number;
  fresh: boolean;
}
/**
 * What frameos.video returns: an image ref an img's src takes, its picture the frame due now (docs/video.md). Its
 * id is 0 when it cannot play (an ESP32, the preview, a missing file): error says why, and an img of it draws nothing.
 */
interface FrameOSVideoRef extends FrameOSImageRef {
  video: string;
  src?: string;
  /** loading until its first frame; ended once the last frame showed (not with loop); error: see error. */
  state: "loading" | "playing" | "paused" | "ended" | "error";
  /** Where it is, in seconds. */
  time?: number;
  /** Its length in seconds; null for a live stream (a camera) or one that does not say. */
  duration?: number | null;
  live?: boolean;
  /** The source's own size and frames a second, once known. */
  videoWidth?: number;
  videoHeight?: number;
  fps?: number;
  /** What decodes it: "software", or the frame's hardware ("h264_v4l2m2m" on a Pi 0 to 4, "vaapi"). */
  decoder?: string;
  /** True when the decoder could not keep up and plays with shortcuts (a softer picture). */
  fast?: boolean;
  /** True while its sound is heard (FrameOS 2026.12.7+): it has one, it is not muted, and the frame has an output. */
  audio?: boolean;
  /** Its sound as the frame's mixer lists it (FrameOS 2026.12.7+): see FrameOSSoundSource. */
  source?: string;
  mixer?: FrameOSMixerLevel;
  /** What is heard of it now, when asked with bars / wave (FrameOS 2026.12.7+). */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  /** Its file's tags, when it says them (FrameOS 2026.12.7+). */
  meta?: { title?: string; artist?: string };
  error?: string;
}
/** The owner's level for one sound, set on the frame page's mixer and kept by the sound's source key. */
interface FrameOSMixerLevel {
  /** 0 to 100, under the frame's volume. */
  volume: number;
  muted: boolean;
}
/** A 10-band equalizer (Winamp's bands: 60, 170, 310, 600, 1k, 3k, 6k, 12k, 14k, 16k Hz), each in dB, -12 to 12. */
interface FrameOSEqualizer {
  /** Before the bands, in dB, -12 to 12 (0 by default). */
  preamp?: number;
  /** Ten gains in dB, lowest band first; missing ones are 0. */
  bands?: number[];
}
/** What the source's own tags and stream say of it, where they say it. */
interface FrameOSSoundMeta {
  /** The tags of a file (ID3, Vorbis comments, MP4). */
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  date?: string;
  track?: string;
  /** A radio's current song (its ICY StreamTitle), as it changes. */
  stream?: string;
  /** A radio's name (icy-name). */
  name?: string;
  /** "mp3", "aac", "opus", "vorbis", "flac", "pcm_s16le", ... */
  codec?: string;
  /** kbit/s. */
  bitrate?: number;
  /** Hz. */
  rate?: number;
  channels?: number;
}
/**
 * What frameos.audio returns: a sound with no picture (docs/audio.md). Its id is 0 when it cannot play (an ESP32
 * before FrameOS 2026.12.7, a plane's render, a missing file): error says why; and 0 with state "stopped" when asked
 * by key alone and nothing plays under it.
 */
interface FrameOSAudioRef {
  __frameosType: "audio";
  id: number;
  audio: string;
  /** Its key in the frame's mixer, "<scene id>/<key>": app.frame.sound.sources lists it so (FrameOS 2026.12.7+). */
  source?: string;
  src?: string;
  /** loading until it is heard; ended at its end (not with loop); stopped: released, stopped on the frame page, or never started; error: see error. */
  state: "loading" | "playing" | "paused" | "ended" | "stopped" | "error";
  /** Where it is, in seconds. */
  time?: number;
  /** Its length in seconds; null for a live stream or one that does not say. */
  duration?: number | null;
  live?: boolean;
  /** The app's share of the frame's volume, as last asked. */
  volume?: number;
  muted?: boolean;
  /** True when an output takes it: false when the frame has none, or something mutes it. */
  audible?: boolean;
  /** True when it plays on after its scene stops showing (the default for frameos.audio). */
  background?: boolean;
  /** When the frame's mixer ends it, in ms since 1970; null when it plays on (FrameOS 2026.12.7+). */
  stopAt?: number | null;
  /** The owner's level for it (the frame page's mixer). */
  mixer?: FrameOSMixerLevel;
  meta?: FrameOSSoundMeta;
  /** What is heard of it now, when asked with bars / wave: bars 0..1 lowest first, wave -1..1, peak 0..1 per channel. */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  error?: string;
  /** What it cannot do where it plays, in words a scene can show: in the browser's preview, that it waits for a click on the page, or plays without its equalizer and bars where its server does not let a page read it (FrameOS 2026.12.7+). */
  note?: string;
}
/** One sound the frame's mixer has now (app.frame.sound.sources). */
interface FrameOSSoundSource {
  /** Its stable key: "<scene id>/<key>" for a scene's sound, "feedback" for the frame's signals. */
  source: string;
  /** The scene it is of ("" for the feedback), and its key there. */
  scene: string;
  key: string;
  kind: "audio" | "video" | "feedback" | "record";
  state: "loading" | "playing" | "paused" | "ended" | "stopped" | "error";
  background: boolean;
  /** The owner's level for it, 0 to 100, and its mute. */
  volume: number;
  muted: boolean;
  /** The kind of output it plays on now ("" none; a recording plays on none). */
  output: string;
  /** What the frame page names it by (a file's name, a radio's host), when it has one. */
  label?: string;
  /** When it ends (frameos.audio's stopAt), in ms since 1970. */
  stopAt?: number;
  /** Each channel's level now, 0 to 1. */
  peak?: [number, number];
  /** What its tags say, when they say it (never its src). */
  meta?: { title?: string; artist?: string; stream?: string; name?: string };
}
/**
 * What frameos.record returns (docs/audio.md "Recording"). Its id is 0 when it cannot record (no microphone, the
 * microphone off, no permission, the preview): error says why.
 */
interface FrameOSRecordingRef {
  __frameosType: "recording";
  id: number;
  record: string;
  /** The file it writes, in the assets, its extension its format's. */
  to: string;
  storage?: string;
  /** What it writes: "wav" (16-bit PCM), "wav-adpcm" (IMA ADPCM, an ESP32's), "opus" (Ogg Opus), "m4a" (AAC). */
  format: "wav" | "wav-adpcm" | "opus" | "m4a";
  /** starting until the input is open; done once the file is whole (stopRecord, maxSeconds, the scene gone). */
  state: "starting" | "recording" | "paused" | "done" | "error";
  /** Seconds recorded. */
  time: number;
  /** The file's size so far, in bytes. */
  bytes: number;
  /** The kind of input it hears ("usb", "i2s", "pdm", "codec"). */
  input?: string;
  /** What it hears now, when asked with bars / wave; peak 0..1 per channel (a meter). */
  bars?: number[];
  wave?: number[];
  peak?: [number, number];
  error?: string;
}

interface FrameOSNodeRef {
  __frameosType: "node";
  nodeId: number;
}

interface FrameOSSceneRef {
  __frameosType: "scene";
  sceneId: string;
}

interface FrameOSColorRef {
  __frameosType: "color";
  color: string;
}
interface FrameOSStreamRef { __frameosType: "streamRef"; id?: number; spool?: string; }

/** One scene of the store, as the listing for frames serves it (/api/store/device/scenes). */
interface FrameOSStoreScene {
  id: string;
  name: string;
  category: string | null;
  /** The store's newest version. */
  version: number;
  by: string;
  /** The description, cut to a line or two. */
  about: string;
  /** The cover as a path on the store's host ("/api/store/scenes/<id>/image?version=N"): prefix the store's url. Null without one. */
  image: string | null;
}
/** What frameos.code("read") says: the code editor's host (docs/code-editor.md). */
interface FrameOSCodeFacts {
  /** The action running ("ask", "save"), else "". One at a time. */
  busy: string;
  /** The last action's refusal ("no_plane", "needs_owner", "ai_unavailable", "panel_locked", ...), else "". */
  error: string;
  /** The last action that worked ("ask", "save"), else "". */
  done: string;
  /** The AI's last scene, read whole with frameos.code("draft"); null without one. */
  draft: { id: string; name: string; summary: string } | null;
  /** An AI can be asked: the frame has a control plane. */
  ask: boolean;
  /** A scene can be saved here. */
  save: boolean;
  /** The browser preview's host: it reads scenes and saves or asks nothing. */
  previewOnly?: boolean;
}
/** What frameos.transfer("read") says: files between the assets and the computer showing the frame. */
interface FrameOSTransferFacts {
  /** Files can be picked on the computer and added (op "upload"). */
  upload: boolean;
  /** A file can be saved to the computer (op "download"). */
  download: boolean;
  /** "upload" or "download" while the person at the computer has not answered yet, else "". */
  busy: string;
  /** The last one that worked ("upload", "download"), else "". */
  done: string;
  /** How many files the last one moved. */
  count: number;
  /** Why the last one did not: "cancelled", "too_big", "failed", else "". */
  error: string;
  /** Moves by one at every answer: compare it with the last you saw to know one came. */
  seq: number;
}
/** What frameos.store() says: the scene store as this frame's host knows it (docs/scene-store.md). */
interface FrameOSStore {
  /** The store this frame browses: its cloud provider, else FrameOS Cloud. The app fetches its listing for frames
   * from it (/api/store/device/scenes?version=...): a page of FrameOSStoreScene at a time. */
  url: string;
  /** This frame's FrameOS: the listing offers only what runs on it. */
  version: string;
  /** The action running ("install", "preview", "update", "updateAll", "remove", "discard"), else "". One at a time. */
  busy: string;
  /** The last action's refusal ("offline", "too_many_scenes", "panel_locked", ...), else "". */
  error: string;
  /** The last action that worked, else "": "uptodate" for an update with nothing newer. */
  done: string;
  /** Every scene on the frame that came from the store: its id here, its store scene and the version it is. */
  installed: { id: string; store: string; v: number }[];
  /** The store scene this frame previews, until it is installed or discarded. */
  preview: { store: string; id: string; name: string } | null;
  /** The store scenes on the frame its control plane has a newer version of: the version it has (from) and the
   * newest (to); owner when the new one asks for more access than the frame may give it (its owner updates it).
   * Absent with no control plane and while not known yet (FrameOS 2026.11.15+). */
  updates?: { store: string; name: string; from: number; to: number; owner?: boolean }[];
  /** A scene not from the store may be removed too (a frame with no control plane). */
  removeAny: boolean;
  /** The browser preview's host: Preview, Show and Discard only, and "preview_only" for install, update and remove. Absent on a frame. */
  previewOnly?: boolean;
}
/** What frameos.frame("read") says: the facts the frame page shows (docs/scene-settings.md "The frame page"). */
interface FrameOSFrameFacts {
  /** Absent where there is no network to set from the frame (the browser preview). */
  wifi?: {
    /** "connected", "connecting", "notFound", "auth", "hotspot", "unset" or "off". */
    state: string;
    ssid: string;
    ip?: string;
    /** The signal in dBm, while connected. */
    rssi?: number;
    /** The setup hotspot's name, while it is up. */
    hotspot?: string;
    /** The networks in range by name, from the last scan. */
    networks: string[];
    scanning: boolean;
    /** A password is saved. */
    password: boolean;
  };
  rotate: number;
  renderScale: number;
  battery?: { percent: number };
  /** The control plane that manages the frame, when one does. */
  managedBy?: string;
  version?: string;
  /** The device commands this host runs besides render and reboot ("restart" on a Raspberry Pi). */
  actions: string[];
  /** What the last apply could not do. */
  note?: string;
}

/**
 * What JSX makes in an app (.tsx): get() can return it as its image. An <svg>
 * is drawn as it is; any other element is a UI laid out with Tailwind classes
 * (className="flex items-center gap-2 p-4 bg-slate-900 text-white") —
 * docs/jsx-ui.md has what is supported. <img src={...}> takes the image
 * frameos.fetchImage or frameos.loadAssetImage returned.
 */
interface FrameOSElement { type: string; props: Record<string, any>; }
/** What a handler gets: the pointer event, and where in the element it was. */
interface FrameOSUiEvent {
  type: "tap" | "doubleTap" | "longPress" | "swipe" | "pinch" | "pointerDown" | "pointerUp" | "pointerMove" | "change" | "keyDown";
  x: number;
  y: number;
  localX: number;
  localY: number;
  /** The element's size, in scene pixels: localX / width is how far along it the pointer is, at any frame size. Absent before 2026.10.22. */
  width?: number;
  height?: number;
  pointerId?: number;
  pointerType?: "mouse" | "touch" | "pen";
  /** A swipe's way: "left", "right", "up" or "down". */
  direction?: "left" | "right" | "up" | "down";
  /** A swipe's start; a pinch's point between its fingers when the second went down (x, y: when the first lifted). */
  startX?: number;
  startY?: number;
  /** A pinch's spread: how far apart the fingers ended over how far apart they began (below 1 drawn together). Absent before 2026.11.10. */
  scale?: number;
  /** A pointerMove that stands for moves no handler heard (they came while the frame was busy): where those were, x, y, x, y, ... oldest first, from the element's corner as localX and localY. A drawing keeps them all. Absent when there were none, and before 2026.11.15. */
  points?: number[];
  /** onChange of an <input> or <textarea>: its text now (also as target.value, as in React). */
  value?: string;
  target?: { value: string };
  /** onKeyDown of a field: the key ("a", "Enter", "Backspace"). */
  key?: string;
  [key: string]: any;
}
interface FrameOSElementProps {
  className?: string;
  /**
   * The desktop's look for a role of its theme: "page", "bar", "button", "primary", "selected", "field", "option",
   * "picked", "switch", "switchOn", "knob", "knobOn", "muted", "accent", "card", "tile", "tileLit", "keyboard", "key",
   * "keyMod", "keyLit" (docs/jsx-ui.md "Themes"). Where a layout around the scene gives a theme (a desktop and its
   * windows), the role's colors, borders and corners take the place of the element's own; with none, or a role the
   * theme leaves out, it keeps its classes. An element without it always keeps its own; role is not used for this
   * (FrameOS 2026.11.10+; ignored before).
   */
  look?: string;
  children?: any;
  src?: FrameOSImageRef | { image: FrameOSImageRef | null } | null;
  /** A tap on the element; the frame renders again after it. */
  onClick?: (event: FrameOSUiEvent) => void;
  onDoubleClick?: (event: FrameOSUiEvent) => void;
  onLongPress?: (event: FrameOSUiEvent) => void;
  /** A press on the element. Like onPointerMove and onPointerUp, returning false asks for no render: what it did shows with the next one (2026.11.15+; a render after every one before). */
  onPointerDown?: (event: FrameOSUiEvent) => boolean | void;
  onPointerUp?: (event: FrameOSUiEvent) => boolean | void;
  /** The pointer moved: over the element, or anywhere while a press it took is held (captured until the release). e.points has where it passed since the move before. Return false to keep the frame from rendering for it, as a drawing does on e-paper between pieces of a stroke. */
  onPointerMove?: (event: FrameOSUiEvent) => boolean | void;
  /** A swipe that began on the element, with its direction; one in from the screen edge is the frame's. */
  onSwipe?: (event: FrameOSUiEvent) => void;
  /** Two fingers that began on the element moved, as one event when the first lifts: e.scale, e.startX/startY, e.x/y. Neither finger is a tap or a swipe then. Absent before 2026.11.10. */
  onPinch?: (event: FrameOSUiEvent) => void;
  /** <input> and <textarea>: the text shown (keep it in a variable, set it in onChange), a hint while empty, and the kind of field. */
  value?: string | number;
  placeholder?: string;
  /** <input> and <textarea>: the field takes the keyboard when it first shows with this true (a search opened by a button). FrameOS 2026.12.8+; ignored before. */
  autoFocus?: boolean;
  type?: "text" | "password" | "number";
  /** Every edit of a field, with its text now: e.value, or e.target.value. onInput is the same. Absent before 2026.10.22. */
  onChange?: (event: FrameOSUiEvent) => void;
  onInput?: (event: FrameOSUiEvent) => void;
  /** A key typed into a field (on the screen's keyboard or a real one), before it is applied: e.key. */
  onKeyDown?: (event: FrameOSUiEvent) => void;
  [attribute: string]: any;
}
/**
 * <Scene id="..." /> draws another scene of this frame, at the place and size the UI
 * gives it (flex-1 unless the classes say). Other props are that scene's state. It renders on its
 * own schedule. FrameOS 2026.11.5+.
 */
declare const Scene: string;
/**
 * <yield />: where a layout shows the scene it wraps (docs/scene-layouts.md).
 * FrameOS 2026.11.5+.
 */
declare namespace JSX {
  type Element = FrameOSElement;
  interface ElementChildrenAttribute { children: {}; }
  interface IntrinsicElements { [tag: string]: FrameOSElementProps; }
}
/**
 * memo(Component), as React's: called with props shallow-equal to the call
 * before at its place (its key, else its place and type), the component does
 * not run and the frame takes its layout and drawing back as they were.
 */
declare function memo<P extends Record<string, any>>(component: (props: P) => any): (props: P & { key?: string | number }) => any;
/**
 * signal(value): a value a component reads through .value, which subscribes
 * it. Setting it redraws only the components that read it, without running
 * get() (docs/jsx-ui.md "Signals"). .peek() reads without subscribing.
 * FrameOS 2026.11.14+.
 */
interface Signal<T> { value: T; peek(): T; }
declare function signal<T>(value: T): Signal<T>;
/**
 * React's hooks, for a component (get() is the root one) of the tree the
 * frame keeps (FrameOS 2026.12.7+, docs/jsx-ui.md "Components and their state"): the
 * same hooks in the same order at every run. Setting a component's state
 * redraws that component alone, without get(). The state lives with the
 * app's interpreter, which a frame may let go between renders: what must
 * outlive it goes in app.state (setState) or frameos.remember.
 */
declare function useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
declare function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
declare function useReducer<S, A, I>(reducer: (state: S, action: A) => S, initial: I, init: (initial: I) => S): [S, (action: A) => void];
declare function useMemo<T>(make: () => T, deps: readonly any[]): T;
declare function useCallback<T extends (...args: any[]) => any>(fn: T, deps: readonly any[]): T;
declare function useRef<T>(initial: T): { current: T };
/**
 * Runs once the tree is read and before it is drawn, when the component is
 * new, when a dep changed, or at every run without deps; what it sets is
 * drawn by the same render. Return a cleanup: it runs before the effect runs
 * again and when the component leaves.
 */
declare function useEffect(effect: () => void | (() => void), deps?: readonly any[]): void;
declare function useLayoutEffect(effect: () => void | (() => void), deps?: readonly any[]): void;
interface Context<T> { Provider: (props: { value: T; children?: any }) => any; }
/** A value components read with useContext, from the nearest <Ctx.Provider value={...}> above them. */
declare function createContext<T>(defaultValue: T): Context<T>;
declare function useContext<T>(context: Context<T>): T;

${appInterfaceDeclarations}

${eventTypeDeclarations}
interface FrameOSContext {
${appContextMembers}  [key: string]: any;
}

/** The typed arrays frameos.ops takes. */
type FrameOSTypedArray =
  | Uint8Array
  | Uint8ClampedArray
  | Int8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array;
/** An 8-bit palette frame's cells: one byte each, an index into its palette. */
type FrameOSPixelCells = Uint8Array | Uint8ClampedArray;
/** Up to 256 colors as 0xRRGGBB numbers. */
type FrameOSPalette = number[] | Uint32Array;
${frameosDeclarations}

${globalDeclarations}
`
}

/**
 * What a test file (`<name>.test.ts` next to app.ts) can use, on top of the
 * app's own API: the harness the runtime evaluates before the test module
 * (frameos/src/frameos/js_runtime/app_test_harness.js, docs/js-apps-and-code-nodes.md
 * "Testing an app"). Added to the editor as a second declaration file.
 */
export const appTestTypeDeclarations = `
interface FrameOSMockFn<T extends (...args: any[]) => any = (...args: any[]) => any> {
  (...args: Parameters<T>): ReturnType<T>;
  /** Every call's arguments, in order. */
  calls: Parameters<T>[];
  results: ReturnType<T>[];
  mockImplementation(impl: T): FrameOSMockFn<T>;
  mockReturnValue(value: ReturnType<T>): FrameOSMockFn<T>;
  mockReset(): FrameOSMockFn<T>;
}

interface FrameOSTestApp extends FrameOSApp {
  /** What frameos.getSetting reads in a test. */
  settings: Record<string, any>;
  /** What frameos.remember / recall keep in a test. */
  memory: Map<string, string>;
  /** What frameos.setNextSleep set, or null. */
  nextSleep: number | null;
}

interface FrameOSExpect<T> {
  toBe(expected: T): void;
  toEqual(expected: any): void;
  toStrictEqual(expected: any): void;
  toMatchObject(expected: Record<string, any> | any[]): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeNull(): void;
  toBeUndefined(): void;
  toBeDefined(): void;
  toBeNaN(): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toBeCloseTo(n: number, digits?: number): void;
  toHaveLength(n: number): void;
  toContain(item: any): void;
  toContainEqual(item: any): void;
  toHaveProperty(path: string, value?: any): void;
  toMatch(pattern: string | RegExp): void;
  toBeInstanceOf(cls: any): void;
  /** For a function: it throws, and the message contains the text / matches the pattern. */
  toThrow(expected?: string | RegExp | (new (...args: any[]) => any)): void;
  toHaveBeenCalled(): void;
  toHaveBeenCalledTimes(n: number): void;
  toHaveBeenCalledWith(...args: any[]): void;
  toHaveBeenLastCalledWith(...args: any[]): void;
}

declare function describe(name: string, fn: () => void): void;
declare namespace describe {
  function skip(name: string, fn: () => void): void;
  function only(name: string, fn: () => void): void;
}
declare function it(name: string, fn: () => void): void;
declare namespace it {
  function skip(name: string, fn: () => void): void;
  function only(name: string, fn: () => void): void;
  function todo(name: string): void;
}
declare const test: typeof it;
declare function beforeEach(fn: () => void): void;
declare function afterEach(fn: () => void): void;
declare function beforeAll(fn: () => void): void;
declare function afterAll(fn: () => void): void;
declare function expect<T>(received: T): FrameOSExpect<T> & { not: FrameOSExpect<T> };

/**
 * An app object like the runtime hands get(): config.json's field defaults
 * under the given config, state, frame (800x480, UTC) and settings. It is
 * the app frameos.setState, remember, recall, getSetting and setNextSleep
 * act on until the next makeApp (or useApp).
 */
declare function makeApp(options?: {
  config?: Record<string, any>;
  state?: Record<string, any>;
  frame?: Partial<FrameOSApp["frame"]>;
  settings?: Record<string, any>;
  nodeId?: number;
  nodeName?: string;
}): FrameOSTestApp;
declare function useApp(app: FrameOSTestApp): FrameOSTestApp;
/** A render context: { event: "render", payload: {} } under what is given. */
declare function makeContext(context?: Partial<FrameOSContext>): FrameOSContext;

/**
 * Everything that leaves the interpreter throws until the test mocks it, so a
 * test never touches the network: mock.httpRequest(...), mock.fetchImage(...)
 * and so on replace that frameos function for the test and return the mock
 * function (its .calls say what the app asked for). fetchText and fetchJson
 * go through the mocked httpRequest by default. Restored after each test.
 */
declare const mock: {
  fn<T extends (...args: any[]) => any>(impl?: T): FrameOSMockFn<T>;
  frameos<K extends keyof typeof frameos>(name: K, impl?: (typeof frameos)[K]): FrameOSMockFn<(typeof frameos)[K]>;
  /** Back to the test defaults. */
  restore(): void;
  /** A { status, headers, body } reply for mock.httpRequest (headers {} unless extra has some); an object body is sent as JSON. */
  response(status: number, body?: string | Record<string, any> | any[], extra?: Record<string, any>): { status: number; headers: Record<string, string>; body: string } & Record<string, any>;
  json(body: any, status?: number): { status: number; headers: Record<string, string>; body: string };
  /** A frameos.fetchImage reply with an image reference the app can return. */
  image(spec?: { width?: number; height?: number; [key: string]: any }): { image: FrameOSImageRef; width: number; height: number; [key: string]: any };
  httpRequest(impl?: (typeof frameos)["httpRequest"]): FrameOSMockFn<(typeof frameos)["httpRequest"]>;
  fetchText(impl?: (typeof frameos)["fetchText"]): FrameOSMockFn<(typeof frameos)["fetchText"]>;
  fetchJson(impl?: (typeof frameos)["fetchJson"]): FrameOSMockFn<(typeof frameos)["fetchJson"]>;
  fetchImage(impl?: (typeof frameos)["fetchImage"]): FrameOSMockFn<(typeof frameos)["fetchImage"]>;
  getSetting(impl?: (typeof frameos)["getSetting"]): FrameOSMockFn<(typeof frameos)["getSetting"]>;
  setState(impl?: (typeof frameos)["setState"]): FrameOSMockFn<(typeof frameos)["setState"]>;
  remember(impl?: (typeof frameos)["remember"]): FrameOSMockFn<(typeof frameos)["remember"]>;
  recall(impl?: (typeof frameos)["recall"]): FrameOSMockFn<(typeof frameos)["recall"]>;
  setNextSleep(impl?: (typeof frameos)["setNextSleep"]): FrameOSMockFn<(typeof frameos)["setNextSleep"]>;
  dispatch(impl?: (typeof frameos)["dispatch"]): FrameOSMockFn<(typeof frameos)["dispatch"]>;
  accelerometer(impl?: (typeof frameos)["accelerometer"]): FrameOSMockFn<(typeof frameos)["accelerometer"]>;
  climate(impl?: (typeof frameos)["climate"]): FrameOSMockFn<(typeof frameos)["climate"]>;
  tone(impl?: (typeof frameos)["tone"]): FrameOSMockFn<(typeof frameos)["tone"]>;
  frame(impl?: (typeof frameos)["frame"]): FrameOSMockFn<(typeof frameos)["frame"]>;
  code(impl?: (typeof frameos)["code"]): FrameOSMockFn<(typeof frameos)["code"]>;
  listAssets(impl?: (typeof frameos)["listAssets"]): FrameOSMockFn<(typeof frameos)["listAssets"]>;
  assetExists(impl?: (typeof frameos)["assetExists"]): FrameOSMockFn<(typeof frameos)["assetExists"]>;
  assetSize(impl?: (typeof frameos)["assetSize"]): FrameOSMockFn<(typeof frameos)["assetSize"]>;
  readAsset(impl?: (typeof frameos)["readAsset"]): FrameOSMockFn<(typeof frameos)["readAsset"]>;
  writeAsset(impl?: (typeof frameos)["writeAsset"]): FrameOSMockFn<(typeof frameos)["writeAsset"]>;
  appendAsset(impl?: (typeof frameos)["appendAsset"]): FrameOSMockFn<(typeof frameos)["appendAsset"]>;
  deleteAsset(impl?: (typeof frameos)["deleteAsset"]): FrameOSMockFn<(typeof frameos)["deleteAsset"]>;
  makeAssetFolder(impl?: (typeof frameos)["makeAssetFolder"]): FrameOSMockFn<(typeof frameos)["makeAssetFolder"]>;
  loadAssetImage(impl?: (typeof frameos)["loadAssetImage"]): FrameOSMockFn<(typeof frameos)["loadAssetImage"]>;
  openAssetStream(impl?: (typeof frameos)["openAssetStream"]): FrameOSMockFn<(typeof frameos)["openAssetStream"]>;
  createStream(impl?: (typeof frameos)["createStream"]): FrameOSMockFn<(typeof frameos)["createStream"]>;
  fetchStream(impl?: (typeof frameos)["fetchStream"]): FrameOSMockFn<(typeof frameos)["fetchStream"]>;
  streamRead(impl?: (typeof frameos)["streamRead"]): FrameOSMockFn<(typeof frameos)["streamRead"]>;
  streamWrite(impl?: (typeof frameos)["streamWrite"]): FrameOSMockFn<(typeof frameos)["streamWrite"]>;
  streamAtEnd(impl?: (typeof frameos)["streamAtEnd"]): FrameOSMockFn<(typeof frameos)["streamAtEnd"]>;
  streamRewind(impl?: (typeof frameos)["streamRewind"]): FrameOSMockFn<(typeof frameos)["streamRewind"]>;
  streamClose(impl?: (typeof frameos)["streamClose"]): FrameOSMockFn<(typeof frameos)["streamClose"]>;
  openLines(impl?: (typeof frameos)["openLines"]): FrameOSMockFn<(typeof frameos)["openLines"]>;
  nextLine(impl?: (typeof frameos)["nextLine"]): FrameOSMockFn<(typeof frameos)["nextLine"]>;
  nextBlock(impl?: (typeof frameos)["nextBlock"]): FrameOSMockFn<(typeof frameos)["nextBlock"]>;
  timeZone(impl?: (typeof frameos)["timeZone"]): FrameOSMockFn<(typeof frameos)["timeZone"]>;
  measureText(impl?: (typeof frameos)["measureText"]): FrameOSMockFn<(typeof frameos)["measureText"]>;
  measure(impl?: (typeof frameos)["measure"]): FrameOSMockFn<(typeof frameos)["measure"]>;
  log(impl?: (typeof frameos)["log"]): FrameOSMockFn<(typeof frameos)["log"]>;
  error(impl?: (typeof frameos)["error"]): FrameOSMockFn<(typeof frameos)["error"]>;
};
`
