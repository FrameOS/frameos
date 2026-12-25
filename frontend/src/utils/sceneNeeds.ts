/**
 * What a scene needs of the frame it runs on, read from its own JSON: the
 * store's "fits" badges and filter (docs/scene-store.md "What a scene
 * needs"). Not a category: a game can be a touch game on e-paper or an
 * arcade game that only plays on a fast screen, and the store's shelves say
 * what a scene is about, never which panel it is for.
 *
 * - `fast`: a fast screen (an LCD or HDMI). The scene redraws more than once a
 *   second (`refreshInterval` under 1 s): animation, a game loop, smooth
 *   motion. E-paper cannot show it, and a frame's own store leaves it out
 *   there.
 * - `touch`: it is used with taps or a mouse, one thing to the runtime (JSX
 *   handlers, pointer events).
 * - `keys`: it is used with a keyboard (key events, text input).
 * - `buttons`: it is used with the frame's own buttons (GPIO `button` events).
 * - `linux`: it runs a program on a Linux frame (Chromium, FFmpeg, a shell
 *   command), which an ESP32 and a cloud-managed frame refuse.
 * - `video`: it plays video or reads frames of one (`frameos.video`,
 *   `videoFrame`, `videoInfo`: docs/video.md), which takes a Raspberry Pi
 *   with ffmpeg. An ESP32 cannot; a cloud-managed Pi can. A scene that plays
 *   it where it can and does without elsewhere states its needs without it
 *   (Files lists no videos on an ESP32).
 * - `sound`: it plays sound (`frameos.audio`: docs/audio.md), which takes a
 *   frame with a speaker: a Raspberry Pi with an output, or an ESP32 with a
 *   codec's speaker or a buzzer that plays sounds, the reTerminal Sticky's
 *   (MP3 and WAV, docs/audio.md "ESP32"). An ESP32 with any other buzzer
 *   alone plays no media: its store leaves such a scene out
 *   (`without=sound`). A tone (`frameos.tone`) plays everywhere and a
 *   video's soundtrack is part of the video: neither is this need.
 * - `microphone`: it records what the frame hears (`frameos.record`:
 *   docs/audio.md "Recording"), which takes a frame with a microphone: a Pi
 *   with one, or an ESP32 with a PDM microphone or a codec's. An ESP32 with
 *   none leaves such a scene out of its store (`without=microphone`). A Pi's
 *   never does: a USB microphone can come any minute, and such a scene says
 *   when none is there. It is a red permission too (sceneAccess.ts).
 * - `accelerometer`: it is moved by tilting, flicking or shaking the frame
 *   (`frameos.accelerometer()`, or the `tilt`, `flick`, `shake` and
 *   `orientation` events: docs/accelerometer.md), which a frame with an
 *   accelerometer has (the reTerminal Sticky, the Waveshare 1.75" AMOLED). It
 *   rules nothing out (a scene that reads it plays by touch or keys
 *   elsewhere), and such a frame's own store puts it first. `app.frame
 *   .accelerometer` alone only asks whether there is one: no need.
 * - `climate`: it shows the frame's own temperature and humidity
 *   (`frameos.climate()`: docs/climate.md), which the reTerminal Sticky and
 *   E-series and the XIAO EE03 have a sensor for. It rules nothing out (such a
 *   scene shows a demo elsewhere), and such a frame's own store puts it first.
 *   `app.frame.climate` alone only asks whether there is one: no need.
 * - `round`: no need but a fit: it works on a round screen too (only the
 *   circle inside the panel shows: docs/scene-guide.md "Round panels"). Read
 *   from code that asks `context.round` or `app.frame.round`, or said by
 *   `settings.round` (which wins either way). It rules nothing out; a round
 *   frame's own store puts it first.
 *
 * A scene that knows better says so: `settings.needs`, a list of these, is
 * taken as it is for that scene (a game that turns into a slow puzzle on
 * e-paper redraws many times a second on an LCD but needs no fast screen), so
 * a scene that states its needs and cannot do without video names `video`
 * there. `linux` is added from the risk flags whatever it says.
 *
 * The cloud store works them out at publish time and keeps them on the
 * version (`needs`, cloud/apps/auth-web/src/lib/store.ts), beside the risk
 * flags of sceneAccess.ts. A layout's own redraws are not a scene's: a layout
 * never needs a fast screen.
 *
 * Plain TypeScript on unknown input, no imports: the cloud server compiles it
 * under its stricter tsconfig.
 */

import { sceneNodes } from './sceneApp'

export type SceneNeed =
  | 'fast'
  | 'touch'
  | 'keys'
  | 'buttons'
  | 'accelerometer'
  | 'climate'
  | 'linux'
  | 'video'
  | 'sound'
  | 'microphone'
  | 'round'
export const SCENE_NEEDS: readonly SceneNeed[] = [
  'fast',
  'touch',
  'keys',
  'buttons',
  'accelerometer',
  'climate',
  'linux',
  'video',
  'sound',
  'microphone',
  'round',
]

const needLabels: Record<SceneNeed, string> = {
  fast: 'Fast screen',
  touch: 'Touch & mouse',
  keys: 'Keyboard',
  buttons: 'Buttons',
  accelerometer: 'Accelerometer',
  climate: 'Climate sensor',
  linux: 'Pi only',
  video: 'Video',
  sound: 'Sound',
  microphone: 'Microphone',
  round: 'Round screen',
}

const needDescriptions: Record<SceneNeed, string> = {
  fast: 'Redraws many times a second: made for an LCD or HDMI screen. E-paper cannot keep up.',
  touch: 'Used with taps and swipes on a touch screen, or with a mouse.',
  keys: 'Used with a keyboard.',
  buttons: "Used with the frame's own buttons.",
  accelerometer:
    'Tilt or shake the frame: made for a frame with an accelerometer (the reTerminal Sticky, the Waveshare 1.75" AMOLED). Elsewhere it plays by touch or keys where the scene offers that.',
  climate:
    "Shows the frame's own temperature and humidity: made for a frame with a climate sensor (the reTerminal Sticky and E-series, the XIAO EE03). Elsewhere it shows a demo.",
  linux:
    'Runs a program on the frame (Chromium, FFmpeg or a shell command): a Raspberry Pi only, not an ESP32 or a cloud-managed frame.',
  video: 'Plays video: a Raspberry Pi frame with FFmpeg (every FrameOS image has it), not an ESP32.',
  sound: 'Plays sound: a frame with a speaker (a Raspberry Pi, or an ESP32 with a codec) or the reTerminal Sticky, on its buzzer.',
  microphone: 'Records sound: a frame with a microphone.',
  round: 'Made for round screens too: it keeps inside the circle. It looks the same on any other screen.',
}

export function sceneNeedLabel(need: SceneNeed): string {
  return needLabels[need]
}

export function sceneNeedDescription(need: SceneNeed): string {
  return needDescriptions[need]
}

export function isSceneNeed(value: unknown): value is SceneNeed {
  return typeof value === 'string' && (SCENE_NEEDS as readonly string[]).includes(value)
}

/** The known needs among stored ones, in SCENE_NEEDS order. */
export function knownSceneNeeds(needs: readonly unknown[] | null | undefined): SceneNeed[] {
  const have = new Set((needs ?? []).filter(isSceneNeed))
  return SCENE_NEEDS.filter((need) => have.has(need))
}

/** Pointer events by the contract's names, old aliases included (docs/events-contract.json). */
const POINTER_EVENTS = new Set([
  'pointerDown',
  'pointerMove',
  'pointerUp',
  'pointerCancel',
  'tap',
  'doubleTap',
  'longPress',
  'swipe',
  'edgeSwipe',
  'pinch',
  'wheel',
  'click',
  'mouseDown',
  'mouseMove',
  'mouseUp',
  'touchStart',
  'touchMove',
  'touchEnd',
])

/** Code that asks whether the screen is round (`context.round`, `app.frame.round`). */
const ROUND_READ = /\b(?:context|frame)\s*\??\.\s*round\b/

/** A keyboard. */
const KEY_EVENTS = new Set(['keyDown', 'keyUp', 'textInput'])
/** The frame's own buttons (GPIO). */
const BUTTON_EVENTS = new Set(['button'])

/** Moving the frame (docs/accelerometer.md): the contract's motion events. */
const MOTION_EVENTS = new Set(['tilt', 'flick', 'shake', 'orientation'])
/** Code that reads the accelerometer; `app.frame.accelerometer` only asks whether there is one. */
const ACCELEROMETER_CALL = /\bframeos\s*\.\s*accelerometer\s*\(/
// Compared with or switched on, as onEvent does: 'orientation' alone is also a
// photo's EXIF key.
const MOTION_NAME = /(?:===?\s*|\bcase\s+)['"`](?:tilt|flick|shake|orientation)['"`]/

/** Code that reads the climate sensor (docs/climate.md). */
const CLIMATE_CALL = /\bframeos\s*\.\s*climate\s*\(/

/** Code that plays video or reads its frames (docs/video.md). */
const VIDEO_CALL = /\bframeos\s*\.\s*video(?:Frame|Info)?\s*\(/
/** Code that plays sound (docs/audio.md); a tone is no need. */
const AUDIO_CALL = /\bframeos\s*\.\s*audio\s*\(/
/** Code that records sound (docs/audio.md "Recording"). */
const RECORD_CALL = /\bframeos\s*\.\s*(?:record|stopRecord)\s*\(/

/** Built-in apps that start a program on the frame (sceneAccess.ts gives them `shell`). */
const LINUX_APPS = new Set(['data/chromiumScreenshot', 'data/rstpSnapshot'])

const POINTER_HANDLER =
  /\bon(?:Click|DoubleClick|Tap|DoubleTap|LongPress|Press|PressIn|PressOut|Pointer(?:Down|Up|Move|Enter|Leave|Cancel)|Mouse(?:Down|Up|Move)|Touch(?:Start|Move|End)|Drag(?:Start|End)?|Swipe|Wheel|Scroll)\s*[=:]/
const KEY_HANDLER = /\bon(?:KeyDown|KeyUp|KeyPress|TextInput)\s*[=:]/
const POINTER_NAME = new RegExp(`['"\`](?:${[...POINTER_EVENTS].join('|')})['"\`]`)
// Not 'button': JSX says look="button" and type="button" for what a tap presses.
const KEY_NAME = /['"`](?:keyDown|keyUp|textInput)['"`]/
// An app that subscribes to the frame's buttons by event name.
const BUTTON_NAME = /['"`](?:button)['"`]\s*[,\])]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function scenesOf(scenes: unknown): Record<string, unknown>[] {
  if (Array.isArray(scenes)) {
    return scenes.filter(isRecord)
  }
  return isRecord(scenes) ? [scenes] : []
}

function settingsOf(scene: Record<string, unknown>): Record<string, unknown> {
  return isRecord(scene.settings) ? scene.settings : {}
}

function isLayout(scene: Record<string, unknown>): boolean {
  return settingsOf(scene).isLayout === true
}

function nodesOf(scene: Record<string, unknown>): Record<string, unknown>[] {
  return sceneNodes(scene).filter(isRecord)
}

function dataOf(node: Record<string, unknown>): Record<string, unknown> {
  return isRecord(node.data) ? node.data : {}
}

/** Every source text of a scene's JS apps and code nodes, config.json excluded. */
function codeOf(scene: Record<string, unknown>): string[] {
  const texts: string[] = []
  const apps = isRecord(scene.apps) ? scene.apps : {}
  for (const app of Object.values(apps)) {
    const sources = isRecord(app) && isRecord(app.sources) ? app.sources : {}
    for (const [file, text] of Object.entries(sources)) {
      if (typeof text === 'string' && file !== 'config.json' && !file.endsWith('.json')) {
        texts.push(text)
      }
    }
  }
  for (const node of nodesOf(scene)) {
    const data = dataOf(node)
    if (node.type === 'code' && typeof data.code === 'string') {
      texts.push(data.code)
    }
  }
  return texts
}

/** The events a scene's JS apps subscribe to in their config.json (`events`). */
function appEventsOf(scene: Record<string, unknown>): string[] {
  const events: string[] = []
  const apps = isRecord(scene.apps) ? scene.apps : {}
  for (const app of Object.values(apps)) {
    const sources = isRecord(app) && isRecord(app.sources) ? app.sources : {}
    const config = sources['config.json']
    if (typeof config !== 'string') {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(config)
      if (isRecord(parsed) && Array.isArray(parsed.events)) {
        events.push(...parsed.events.filter((name): name is string => typeof name === 'string'))
      }
    } catch {
      // not JSON: no events
    }
  }
  return events
}

function refreshIntervalOf(scene: Record<string, unknown>): number | null {
  const value = settingsOf(scene).refreshInterval
  const seconds = typeof value === 'string' ? Number(value) : value
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

/** What one scene needs (a layout never needs a fast screen). */
export function sceneNeedsForScene(scene: unknown, riskFlags: readonly string[] = []): SceneNeed[] {
  const needs = new Set<SceneNeed>()
  for (const entry of scenesOf(scene)) {
    const round = settingsOf(entry).round
    if (
      round === true ||
      (round !== false && !isLayout(entry) && codeOf(entry).some((text) => ROUND_READ.test(text)))
    ) {
      needs.add('round')
    }
    const stated = settingsOf(entry).needs
    if (Array.isArray(stated)) {
      for (const need of stated) {
        if (isSceneNeed(need) && need !== 'round') {
          needs.add(need)
        }
      }
      continue
    }
    if (codeOf(entry).some((text) => VIDEO_CALL.test(text))) {
      needs.add('video')
    }
    if (codeOf(entry).some((text) => AUDIO_CALL.test(text))) {
      needs.add('sound')
    }
    if (codeOf(entry).some((text) => RECORD_CALL.test(text))) {
      needs.add('microphone')
    }
    const interval = refreshIntervalOf(entry)
    if (!isLayout(entry) && interval !== null && interval < 1) {
      needs.add('fast')
    }
    const events = new Set<string>(appEventsOf(entry))
    for (const node of nodesOf(entry)) {
      const data = dataOf(node)
      if (node.type === 'event' && typeof data.keyword === 'string') {
        events.add(data.keyword)
      }
      if (node.type === 'app' && typeof data.keyword === 'string' && LINUX_APPS.has(data.keyword)) {
        needs.add('linux')
      }
    }
    const code = codeOf(entry)
    if (
      [...events].some((name) => POINTER_EVENTS.has(name)) ||
      code.some((text) => POINTER_HANDLER.test(text) || POINTER_NAME.test(text))
    ) {
      needs.add('touch')
    }
    if (
      [...events].some((name) => KEY_EVENTS.has(name)) ||
      code.some((text) => KEY_HANDLER.test(text) || KEY_NAME.test(text))
    ) {
      needs.add('keys')
    }
    if ([...events].some((name) => BUTTON_EVENTS.has(name)) || code.some((text) => BUTTON_NAME.test(text))) {
      needs.add('buttons')
    }
    if (
      [...events].some((name) => MOTION_EVENTS.has(name)) ||
      code.some((text) => ACCELEROMETER_CALL.test(text) || MOTION_NAME.test(text))
    ) {
      needs.add('accelerometer')
    }
    if (code.some((text) => CLIMATE_CALL.test(text))) {
      needs.add('climate')
    }
  }
  if (riskFlags.includes('shell')) {
    needs.add('linux')
  }
  return SCENE_NEEDS.filter((need) => needs.has(need))
}

export type SceneRoundChoice = 'auto' | 'yes' | 'no'

/** The scene settings' "Round screens" select: what `settings.round` says, else what the code does. */
export function sceneRoundChoice(round: unknown): SceneRoundChoice {
  return round === true ? 'yes' : round === false ? 'no' : 'auto'
}

/** `settings.round` for a choice of that select (undefined: read it from the code). */
export function sceneRoundFromChoice(choice: unknown): boolean | undefined {
  return choice === 'yes' ? true : choice === 'no' ? false : undefined
}

/** Whether a scene's own code asks if the screen is round: what "Automatic" means. */
export function sceneCodeReadsRound(scene: unknown): boolean {
  return scenesOf(scene).some((entry) => !isLayout(entry) && codeOf(entry).some((text) => ROUND_READ.test(text)))
}

/** What a whole scenes.json needs: the union over its scenes. */
export function sceneNeeds(scenes: unknown, riskFlags: readonly string[] = []): SceneNeed[] {
  return sceneNeedsForScene(scenesOf(scenes), riskFlags)
}

/** What a frame can do, as its own store app and the store front ask (docs/scene-store.md). */
export interface FrameFit {
  /** A fast screen: an LCD or HDMI. */
  fast?: boolean
  /** Runs Linux programs: a Pi frame that is not cloud-managed. */
  linux?: boolean
  /** Plays video: a Pi frame (docs/video.md), cloud-managed or not. */
  video?: boolean
  /** Plays sound: a Pi frame (docs/audio.md), cloud-managed or not, or an ESP32 with a codec's speaker or a buzzer that plays sounds. */
  sound?: boolean
  /** Records sound: a frame with a microphone (docs/audio.md "Inputs"), a Pi's or an ESP32's. */
  microphone?: boolean
}

/**
 * Whether a scene with these needs can run on such a frame. Touch and keys
 * never rule a scene out: a frame's buttons and the frame page reach any
 * scene, and a frame's own store is itself used by taps.
 */
export function sceneFitsFrame(needs: readonly unknown[] | null | undefined, frame: FrameFit): boolean {
  const known = knownSceneNeeds(needs)
  if (known.includes('fast') && frame.fast === false) {
    return false
  }
  if (known.includes('linux') && frame.linux === false) {
    return false
  }
  if (known.includes('video') && frame.video === false) {
    return false
  }
  if (known.includes('sound') && frame.sound === false) {
    return false
  }
  if (known.includes('microphone') && frame.microphone === false) {
    return false
  }
  return true
}
