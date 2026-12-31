// Types for the FrameOS scenes JSON and the preview worker protocol. These
// mirror the FrameOS backend/frontend definitions (frontend/src/types.tsx and
// frameos/src/frameos/types.nim) for the parts a browser preview needs.

import { HOST_EVENT_NAMES, KEYBOARD_EVENT_NAMES, POINTER_EVENT_NAMES } from './events.gen'

/** One showIf condition: compare a (state) field's value against `value`. */
export interface ConfigFieldCondition {
  field?: string
  operator?: 'eq' | 'ne' | 'gt' | 'lt' | 'gte' | 'lte' | 'empty' | 'notEmpty' | 'in' | 'notIn' | null
  value?: unknown
}

/** All conditions inside `and` must match; top-level conditions are OR-ed. */
export interface ConfigFieldConditionAnd {
  and: ConfigFieldCondition[]
}

export type ShowIfCondition = ConfigFieldCondition | ConfigFieldConditionAnd

/**
 * One choice of a 'select' field: a plain string (the value doubles as the label),
 * or an explicit pair when the stored value and the text shown differ.
 */
export type SelectFieldOption = string | { value: string; label: string }

/** A scene state field, as found in a scene JSON's `fields` array. */
export interface StateField {
  name: string
  label?: string
  type?: string
  value?: unknown
  options?: SelectFieldOption[]
  placeholder?: string
  required?: boolean
  secret?: boolean
  persist?: 'memory' | 'disk'
  access?: 'private' | 'public'
  showIf?: ShowIfCondition[]
  /** `refreshInterval`: this field's value is the scene's seconds between renders (one per scene). */
  role?: 'refreshInterval'
}

export interface SceneNode {
  id?: string
  type?: string
  data?: Record<string, unknown> & { keyword?: string; config?: Record<string, unknown> }
}

/** A FrameOS scene as exported in scenes.json / template zips. */
export interface FrameOSScene {
  id: string
  name?: string
  nodes?: SceneNode[]
  edges?: unknown[]
  fields?: StateField[]
  settings?: Record<string, unknown>
  default?: boolean
  [key: string]: unknown
}

/** frameos_wasm_scene_info() payload, sent with the worker's `ready` message. */
export interface SceneInfo {
  loaded: number
  currentSceneId: string
  currentSceneName: string
  defaultSceneId: string
  renderRequested: boolean
  scenes: { id: string; name: string; refreshInterval: number }[]
}

export interface PreviewFrame {
  width: number
  height: number
  renderMs: number
}

/** One entry of the browser asset folder (the runtime's /srv/assets). */
export interface PreviewAssetEntry {
  /** Path relative to the folder root, e.g. `photos/beach.jpg`. */
  path: string
  /** Bytes; 0 for folders. */
  size: number
  /** Last modification, ms since the epoch. */
  mtime: number
  isDir: boolean
}

/** What the worker reports about the runtime itself (its `ready` message). */
export interface PreviewRuntimeInfo {
  /** The FrameOS version the wasm bundle was built from, in the published
   * form a frame reports ("2026.9.0") — null for a bundle older than the
   * export. The preview renders with this interpreter; a frame renders with
   * its own firmware, and the two can differ between releases. */
  version: string | null
  /** Whether the bundle takes pointer input (`mouseMove` as 0..32767, no
   * render per move — see ./pointer). False for a bundle from before it,
   * which a page must not forward pointers to. */
  pointerEvents: boolean
  /** Whether the bundle takes input v2 (2026.9.23): `pointerMove` /
   * `pointerDown` / `pointerUp` / `pointerCancel` with a position, an id and
   * a type, `wheel`, and the keyboard as `keyDown` / `keyUp` / `textInput`
   * (see ./pointer). False sends the older bundle the old mouse events and
   * no keys. */
  inputEvents: boolean
  /** Whether the bundle takes a button's edges as `gpio` (2026.10.16): `down`
   * when it is pressed, `up` when it is let go, from which the runtime makes
   * the `button` `press`, `doublePress` or `longPress` (see
   * `FrameOSPreview.buttonDown`). False sends the older bundle one `button`
   * per press, on the release. */
  gpioEvents: boolean
  /** Whether the `sceneState` option reached the scene before its first
   * render. False for a bundle from before it, or with nothing to seed: a
   * page that has values to keep sends them with `setSceneState`. */
  sceneStateSeeded: boolean
  /** Whether the bundle can take a new size without starting over
   * (`FrameOSPreview.resize`). */
  resize: boolean
  /** Whether the bundle says what the mouse cursor looks like over the
   * picture (`FrameOSPreview.cursorShape`, the `drawnCursor` option). */
  cursor: boolean
  /** Whether the bundle has Upload and Download in the Files scene
   * (`fileTransfer` option, `FrameOSPreview.answerFileRequest`). */
  fileTransfer: boolean
  /** Whether the page plays the scenes' `frameos.audio` (the `sound`
   * option, 2026.12.7; docs/audio.md "The browser"). */
  sound?: boolean
  /** Whether the page plays the scenes' `frameos.video` (the `video` option;
   * docs/video.md "The browser"). */
  video?: boolean
}

/** How the runtime's /srv/assets is backed, sent with the worker's `ready` message. */
export interface PreviewAssetsInfo {
  /** False when the wasm bundle has no filesystem export at all. */
  mounted: boolean
  /** True when the folder is kept in this browser's IndexedDB between
   * previews; false when it lives in memory for this worker only. */
  persistent: boolean
  /** The folder's absolute path inside the runtime (`/srv/assets`). */
  root: string
  /** Size ceiling for the folder in bytes. */
  maxBytes: number
}

/** An interactive scene event (custom `event` node) usable as a button. */
export interface SceneEventButton {
  keyword: string
  label: string | null
}

/** Events the host sends on its own — lifecycle events and scene commands
 * (docs/events-contract.json, generated into ./events.gen); not useful as
 * interactive buttons. */
export const LIFECYCLE_EVENTS = new Set(HOST_EVENT_NAMES)

/** Pointer input: the canvas sends the mouse events itself, with a position
 * (see ./pointer). A button could only send one without — and a `wheel`
 * without its deltas, which only a frame's mouse produces. */
export const POINTER_EVENTS = new Set(POINTER_EVENT_NAMES)

/** Keyboard input: the focused canvas sends the keys itself (see ./pointer);
 * a button could only send a key with no `code`. */
export const KEYBOARD_EVENTS = new Set(KEYBOARD_EVENT_NAMES)

/** The custom event nodes of a scene, deduplicated — render these as buttons. */
export function sceneEventButtons(scene: FrameOSScene | undefined | null): SceneEventButton[] {
  if (!scene) {
    return []
  }
  const events: SceneEventButton[] = []
  const seen = new Set<string>()
  for (const node of scene.nodes ?? []) {
    if (node.type !== 'event') {
      continue
    }
    const data = (node.data ?? {}) as Record<string, unknown> & { config?: Record<string, unknown> }
    // A `gpio` listener is pressed with the same button as a `button` one: the
    // preview holds it and sends the edges (FrameOSPreview.buttonDown).
    const keyword = data.keyword === 'gpio' ? 'button' : String(data.keyword ?? '')
    if (!keyword || LIFECYCLE_EVENTS.has(keyword) || POINTER_EVENTS.has(keyword) || KEYBOARD_EVENTS.has(keyword)) {
      continue
    }
    const label = (data.config?.label ?? data.label ?? null) as string | null
    const dedupeKey = `${keyword}:${label ?? ''}`
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey)
      events.push({ keyword, label: label ? String(label) : null })
    }
  }
  return events
}

/** One line a test (or the app under it) logged: `frameos.log`, `console.*`. */
export interface AppTestLogLine {
  level: 'log' | 'warn' | 'error'
  text: string
}

export interface AppTestError {
  message: string
  stack: string
  expected?: string
  received?: string
}

export interface AppTestResult {
  kind: 'test'
  name: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  logs: AppTestLogLine[]
  error?: AppTestError
}

export interface AppTestSuiteResult {
  kind: 'suite'
  name: string
  status: 'passed' | 'failed' | 'skipped'
  children: (AppTestResult | AppTestSuiteResult)[]
  error?: AppTestError
}

/**
 * The report of one app test file, as the runtime's harness builds it
 * (src/frameos/js_runtime/app_test_harness.js). `error` is set, and the
 * tree empty, when the file itself did not load.
 */
export interface AppTestReport {
  ok: boolean
  file?: string
  error?: string
  counts: { passed: number; failed: number; skipped: number; total: number }
  durationMs: number
  children: (AppTestResult | AppTestSuiteResult)[]
  logs: AppTestLogLine[]
}
