import { EMBEDDED_ESP32_S3, EMBEDDED_ESP32_S31 } from '../../../frontend/src/devices'
import { ESP32_HARDWARE_PRESET_CONFIGS } from '../../../frontend/src/scenes/frame/panels/FrameSettings/esp32Hardware'
import type { ProvisioningCommands } from '../../../frontend/src/scenes/workspace/embeddedFlashRun'
import type { EmbeddedUsbConfigKey } from '../../../frontend/src/models/embeddedUsbLogsModel'
import { SCENE_APP_FIRST_RUNTIME, expandSceneApps } from '../../../frontend/src/utils/sceneApp'
import { consolePanelKey } from '../../../frontend/src/utils/esp32PanelChoices'
import { EMBEDDED_PRESETS_WITH_MICROPHONE } from '../../../frontend/src/utils/voiceChat'
import { SCENE_STORE_ID, type FlasherLayout, type FlasherSample } from './sampleCatalog'
import {
  ANY_BOARD_LAYOUTS,
  BEST_FOR_BOARD,
  CONNECTED_APPS,
  DASHBOARD_SCENES,
  PRESET_LAYOUTS,
  REAL_APPS,
  ROUND_BOARDS,
} from './scenePicks'
import { TOUCH_PRESETS } from './touchPresets'

// A standalone ESP32 (cloud/docs/flasher.md "A standalone frame"): a board
// with no backend and no account, set up by flash.frameos.net from what the
// person picks. The boards are the SPA's hardware presets (one table, which
// mirrors the backend's and the firmware's: esp32Hardware.ts) for an
// ESP32-S3 or an ESP32-S31 (the ESP-Mosaico, its own image) — a C3 or a Pico
// is a thin client and needs a plane to render for it — plus any other S3
// with a panel wired to it.

/** "Other ESP32-S3 board": a panel wired to it, the XIAO's pins unless told. */
export const CUSTOM_BOARD = 'custom'

export { TOUCH_PRESETS }

export interface StandaloneBoard {
  key: string
  label: string
  /** Its chip, as a platform ('esp32-s3', 'esp32-s31'): which release image it takes. */
  platform: string
  /** A carrier board for many panels (the XIAO EE04/EE05), or one with `panelChoices`: pick the panel. */
  panelSelectable: boolean
  /** Its own default panel, as a console key. */
  defaultPanel: string | null
  /** The panels it can have, as console keys, when that is a short list (the
   * XTEINK X4 Pro's glass by batch, a 7.5" V2's 4 grays): picked from these, not every panel. */
  panelChoices: { key: string; label: string }[]
  /** What to say under that pick. */
  panelHint: string | null
  /** The rotation the board is held at (the Sticky stands portrait). */
  rotate: number | null
  touch: boolean
  /** A fast screen (an LCD or an AMOLED): it shows what redraws many times a second. */
  fast: boolean
  /** It has a microphone (a PDM one or a codec's: voiceChat.ts EMBEDDED_PRESETS_WITH_MICROPHONE). */
  microphone: boolean
  /** The flash the board comes with, which decides its layout and so its `/state`. */
  flashSize: string
}

/** A panel that redraws fast: an LCD (the reflective 1-bit one too) or an AMOLED. Every other ESP32 panel is e-paper. */
function deviceIsFast(device: string): boolean {
  return device.startsWith('lcd.') || device.startsWith('rlcd.') || device.startsWith('amoled.')
}

export const standaloneBoards: StandaloneBoard[] = Object.entries(ESP32_HARDWARE_PRESET_CONFIGS)
  .filter(([, config]) => config?.platform === EMBEDDED_ESP32_S3 || config?.platform === EMBEDDED_ESP32_S31)
  .map(([key, config]) => ({
    key,
    label: config!.label,
    platform: config!.platform,
    panelSelectable: config!.panelSelectable === true || Boolean(config!.panelChoices?.length),
    defaultPanel: consolePanelKey(config!.device),
    panelChoices: (config!.panelChoices ?? []).flatMap(({ device, label }) => {
      const key = consolePanelKey(device)
      return key ? [{ key, label }] : []
    }),
    panelHint: config!.panelHint ?? null,
    rotate: typeof config!.rotate === 'number' ? config!.rotate : null,
    touch: TOUCH_PRESETS.has(key),
    fast: deviceIsFast(config!.device),
    microphone: (EMBEDDED_PRESETS_WITH_MICROPHONE as readonly string[]).includes(key),
    flashSize: config!.flashSize,
  }))
  .sort((a, b) => a.label.localeCompare(b.label))

export function standaloneBoard(key: string | null | undefined): StandaloneBoard | null {
  return standaloneBoards.find((board) => board.key === key) ?? null
}

/** The board a `?board=` link names: a preset key, or `custom`. */
export function boardFromQuery(search: string): string | null {
  const value = new URLSearchParams(search).get('board')
  if (!value) {
    return null
  }
  return value === CUSTOM_BOARD || standaloneBoard(value) ? value : null
}

/** A DHCP hostname from the frame's name, as the backend makes one from a
 * frame's host (embedded_hostname_for_frame): letters, digits, dashes, 31
 * at most. */
export function standaloneHostname(name: string): string {
  const hostname = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return hostname.slice(0, 31).replace(/-+$/, '') || 'frameos'
}

// A pin spec as `set pins` takes it: key=number pairs, commas between.
const PIN_SPEC = /^(?:[a-z0-9_]+=-?\d{1,3})(?:,[a-z0-9_]+=-?\d{1,3})*$/

export function pinSpecProblem(spec: string): string | null {
  const trimmed = spec.replace(/\s+/g, '')
  if (!trimmed) {
    return null
  }
  return PIN_SPEC.test(trimmed) ? null : 'Write each pin as name=GPIO, separated by commas, like rst=5,dc=4,cs=3.'
}

export interface StandaloneChoices {
  board: string
  /** The panel, for "Other ESP32-S3 board" and the carrier boards. */
  panel: string
  /** A `set pins` override, for "Other ESP32-S3 board"; empty keeps the XIAO's. */
  pins: string
  name: string
  timeZone: string | null
  wifi: { ssid: string; password: string } | null
}

/** What still has to be chosen before a flash, or null. */
export function standaloneProblem(choices: StandaloneChoices): string | null {
  const board = standaloneBoard(choices.board)
  if (!board && choices.board !== CUSTOM_BOARD) {
    return 'Choose a board.'
  }
  if (choices.board === CUSTOM_BOARD && !choices.panel) {
    return 'Choose the panel.'
  }
  if (choices.board === CUSTOM_BOARD) {
    const problem = pinSpecProblem(choices.pins)
    if (problem) {
      return problem
    }
  }
  if (choices.wifi && /[\r\n\0]/.test(choices.wifi.ssid + choices.wifi.password)) {
    return 'The Wi-Fi name or password has a character the board cannot use.'
  }
  return null
}

function setting(key: EmbeddedUsbConfigKey, value: string, secret = false) {
  return { key, value, secret }
}

/**
 * The console commands that make a stock release image this standalone frame,
 * in order: the board bundle first (`set hardware` applies panel, wiring,
 * buttons, SD slot and battery sensing in one), then what overrides it.
 * No `backend`, no `cloud_url`: a frame with no plane.
 *
 * Then the layout, as the frame's own choice (`set layout`, the frame page's
 * Layout): the scene switcher the board opens on as its home wears the
 * frame's choice alone, never what the scenes name, and so does a scene
 * installed on the frame later. Only the default is sent, however many are
 * installed, and with no default too (`-`, each scene's
 * own): a flash leaves `/state`, and a choice from before with it.
 */
export function standaloneProvisioning(
  choices: StandaloneChoices,
  layout: Pick<FlasherLayout, 'id'> | null = null
): ProvisioningCommands {
  const settings = []
  const board = standaloneBoard(choices.board)
  if (board) {
    settings.push(setting('hardware', board.key))
    if (board.panelSelectable && choices.panel && choices.panel !== board.defaultPanel) {
      // After `set hardware`, which sets the carrier's default panel.
      settings.push(setting('panel', choices.panel))
    }
    if (board.rotate !== null) {
      settings.push(setting('rotate', String(board.rotate)))
    }
  } else {
    settings.push(setting('panel', choices.panel))
    const pins = choices.pins.replace(/\s+/g, '')
    if (pins) {
      settings.push(setting('pins', pins))
    }
  }
  settings.push(setting('hostname', standaloneHostname(choices.name)))
  if (choices.timeZone) {
    settings.push(setting('time_zone', choices.timeZone))
  }
  settings.push(setting('layout', layout?.id || '-'))
  return {
    settings,
    wifi: choices.wifi && choices.wifi.ssid ? { ssid: choices.wifi.ssid, password: choices.wifi.password } : null,
  }
}

// ----- Starter scenes -------------------------------------------------------
//
// The samples are sampleCatalog.ts's index (every repo sample a standalone
// frame can run), ticked one by one or a preset at a time. The Scene store is
// always among them: with it the frame installs the rest without a cable.

/** What the scene list needs to know of the board picked. */
export interface StandaloneBoardKind {
  /** It takes taps: a touch screen (TOUCH_PRESETS). */
  touch: boolean
  /** A fast screen; null before a board is picked. */
  fast: boolean | null
  /** It has a microphone: a scene that records goes on no other board. */
  microphone: boolean
  /** Its flash, which decides its `/state`; null when not known (another S3 board). */
  flashSize: string | null
}

export function standaloneBoardKind(board: string): StandaloneBoardKind {
  const preset = standaloneBoard(board)
  if (preset) {
    return { touch: preset.touch, fast: preset.fast, microphone: preset.microphone, flashSize: preset.flashSize }
  }
  // Another S3 board: its panels are all e-paper, it has no microphone we
  // know of; its flash is read only once the flash starts.
  return { touch: false, fast: board === CUSTOM_BOARD ? false : null, microphone: false, flashSize: null }
}

/**
 * The samples this board is offered, in the list and by every preset: all of
 * them but one that records sound (its `needs` say `microphone`,
 * sceneNeeds.ts) on a board with no microphone. A fast scene runs on
 * e-paper too, so nothing else is held back.
 */
export function samplesForBoard(
  samples: FlasherSample[],
  kind: Pick<StandaloneBoardKind, 'microphone'>
): FlasherSample[] {
  return kind.microphone ? samples : samples.filter((sample) => !sample.needs.includes('microphone'))
}

/** The `state` partition of each flash layout (embedded/esp32/partitions*.csv). */
const STATE_PARTITION_BYTES: Record<string, number> = {
  '4MB': 512 * 1024,
  '8MB': 1024 * 1024,
  '16MB': 8 * 1024 * 1024,
  '32MB': 24 * 1024 * 1024,
}

/** A set holds up to this many scenes on the firmware of FrameOS
 * `STANDALONE_MAX_SCENES_SINCE` and later (FOS_SCENE_STORE_SCENES,
 * embedded/esp32/README.md "How big a set may be"), and
 * `STANDALONE_MAX_SCENES_BEFORE` on the releases before it the flasher may
 * still write. The flasher writes the newest signed release, so the number
 * follows the release its listing names (`standaloneMaxScenes`); until the
 * listing is in, the fewer. */
export const STANDALONE_MAX_SCENES = 256
export const STANDALONE_MAX_SCENES_BEFORE = 128
export const STANDALONE_MAX_SCENES_SINCE = '2026.11.17'

/** Whether the release the listing names ("v2026.11.17") is `since` or a later one; false when it names none. */
function releaseIsSince(release: string | null | undefined, since: string): boolean {
  const numbers = (text: string | null | undefined) =>
    (/^v?(\d+(?:\.\d+)*)/.exec((text ?? '').trim())?.[1] ?? '').split('.').filter(Boolean).map(Number)
  const runs = numbers(release)
  const from = numbers(since)
  if (runs.length === 0) {
    return false
  }
  for (let i = 0; i < Math.max(runs.length, from.length); i++) {
    const difference = (runs[i] ?? 0) - (from[i] ?? 0)
    if (difference !== 0) {
      return difference > 0
    }
  }
  return true
}

/** The most scenes a set holds on the release the listing names ("v2026.11.17"); the fewer when it names none. */
export function standaloneMaxScenes(release: string | null | undefined): number {
  return releaseIsSince(release, STANDALONE_MAX_SCENES_SINCE) ? STANDALONE_MAX_SCENES : STANDALONE_MAX_SCENES_BEFORE
}

/**
 * The scenes as the release the flasher writes reads them. Most samples are
 * one app (`"app"`, no nodes: docs/scene-apps.md), which a firmware from
 * before `SCENE_APP_FIRST_RUNTIME` reads as a scene with nothing in it: such a
 * release, and one the listing does not name, is sent the graph each stands
 * for, which every firmware draws the same. The same array when nothing
 * changes. The picker's sizes are of the scenes as written: the graph is
 * about half a KB a scene more, inside what `STATE_SHARE_FOR_SCENES` leaves.
 */
export function scenesForRelease<T>(scenes: T[], release: string | null | undefined): T[] {
  return releaseIsSince(release, SCENE_APP_FIRST_RUNTIME) ? scenes : expandSceneApps(scenes)
}

/** The share of `/state` a set may take: SPIFFS keeps its own pages, and the
 * scenes keep their state beside them (a reTerminal E1002 held 680 KB of
 * scenes on its 1 MB `/state`, with room for 120 KB more). */
const STATE_SHARE_FOR_SCENES = 0.7

export interface StandaloneSceneRoom {
  bytes: number
  /** The flash it was worked out for. */
  flashSize: string
  /** Not known for this board: worked out for the smallest S3 layout. */
  assumed: boolean
}

/** How many bytes of scenes the board keeps. */
export function standaloneSceneRoom(kind: StandaloneBoardKind): StandaloneSceneRoom {
  const flashSize = kind.flashSize && STATE_PARTITION_BYTES[kind.flashSize] ? kind.flashSize : '8MB'
  return {
    bytes: Math.floor(STATE_PARTITION_BYTES[flashSize]! * STATE_SHARE_FOR_SCENES),
    flashSize,
    assumed: flashSize !== kind.flashSize,
  }
}

/** The console reads at 115200 baud on a USB-UART bridge: about 11 KB a second. */
const USB_UPLOAD_BYTES_PER_SECOND = 11 * 1024
/** Scene JSON goes deflated (`usb_api scenes-deflated`): the samples come to
 * a third or a quarter of their size. */
const USB_DEFLATE_RATIO = 3.5
/** What the board takes to store each scene: its slot file made, which on
 * SPIFFS walks the whole partition three times (half a second each on the
 * 32 MB boards' 24 MB `/state`, embedded/esp32/README.md "What still costs"),
 * so it grows with `/state`; and its bytes written. 105 scenes of 4.2 MB took
 * 302 s on the reTerminal Sticky, 100 s of it on the cable (2026-11-25). */
const USB_SCENE_STORE_SECONDS = 0.1
const USB_SCENE_STORE_SECONDS_PER_24MB = 1.4
const USB_STORE_SECONDS_PER_KB = 0.01

/** About how long the picked scenes take over the cable and onto a board of
 * `flashSize` (standaloneSceneRoom's), in seconds. */
export function sceneUploadSeconds(bytes: number, scenes: number, flashSize: string): number {
  const state = STATE_PARTITION_BYTES[flashSize] ?? STATE_PARTITION_BYTES['8MB']!
  const perScene = USB_SCENE_STORE_SECONDS + (USB_SCENE_STORE_SECONDS_PER_24MB * state) / (24 * 1024 * 1024)
  return Math.ceil(
    bytes / USB_DEFLATE_RATIO / USB_UPLOAD_BYTES_PER_SECOND +
      scenes * perScene +
      (bytes / 1024) * USB_STORE_SECONDS_PER_KB
  )
}

export type ScenePresetKey = 'best' | 'apps' | 'starter' | 'interactive' | 'paper' | 'everything' | 'store'

export interface ScenePreset {
  key: ScenePresetKey
  label: string
  description: string
}

const scenePresets: ScenePreset[] = [
  {
    key: 'apps',
    label: 'Real Applications',
    description:
      'Apps you use on the frame: a browser, book and PDF readers, notes, Bluesky, Plex, Philips Hue and more. Some need an account or a speaker.',
  },
  {
    key: 'starter',
    label: 'A few to start',
    description: 'The Scene store, a clock, the weather and a few tools.',
  },
  {
    key: 'interactive',
    label: 'Interactive LCD scenes',
    description: 'Scenes you tap, type into or play: games, tools and animations.',
  },
  {
    key: 'paper',
    label: 'E-paper dashboards',
    description: 'Scenes that look good on a wall: AI art, weather, calendars, clocks and maps.',
  },
  { key: 'everything', label: 'Everything', description: 'Every scene and layout that runs on this board.' },
  { key: 'store', label: 'Only the Scene store', description: 'Install scenes later from the frame itself.' },
]

/** The presets this board is offered: first its own, "Best for Sticky", on a
 * board that has one (BEST_FOR_BOARD, scenePicks.ts). */
export function boardScenePresets(board: string): ScenePreset[] {
  const best = BEST_FOR_BOARD[board]
  return best
    ? [
        {
          key: 'best',
          label: `Best for ${best.shortName}`,
          description: `The real applications, and scenes that work well on the ${best.shortName} or show what it can do, with the layouts made for it.`,
        },
        ...scenePresets,
      ]
    : scenePresets
}

/** The frame's own tools (the scene switcher puts them first). */
const SYSTEM_CATEGORY = 'System'
const DEMOS_CATEGORY = 'Demos & examples'

// "A few to start" is a choice of taste, so a short list by name, in the
// order they go on: a keys-only board boots into the first one that is not
// the store (a clock). The frame's tools (the "System" category) come too on a
// board that takes taps, whose own screen runs them.
const STARTER_SAMPLES = ['Clock', 'Weather']
const STARTER_TOUCH_SAMPLES = ['Files', 'Calculator', 'Terminal app', 'To-do']
const STARTER_KEYS_SAMPLES = ['Word clock', 'Year progress']

function interactive(sample: FlasherSample): boolean {
  return sample.needs.some((need) => need === 'touch' || need === 'keys' || need === 'fast')
}

/** The samples a preset ticks on this board, in the order they are tried.
 * Any sample the board is offered may go on it (`samplesForBoard`): a fast
 * scene runs on e-paper too (the DVD logo on a fast e-paper, the kitchen
 * sink), so nothing is held back by the panel; the e-paper preset only
 * suggests what looks good there. */
function presetCandidates(
  key: ScenePresetKey,
  samples: FlasherSample[],
  kind: StandaloneBoardKind,
  board: string
): FlasherSample[] {
  const fits = samplesForBoard(samples, kind).filter((sample) => !sample.store)
  const byName = (names: string[]) =>
    names.map((name) => fits.find((sample) => sample.name === name)).filter((sample) => sample !== undefined)
  // An app used by hand needs a touch screen, or to say it works with the frame's own buttons.
  const apps = (names: string[]) =>
    byName(names).filter((sample) => kind.touch || sample.needs.includes('buttons') || !interactive(sample))
  switch (key) {
    case 'best':
      return [...apps(REAL_APPS), ...byName(BEST_FOR_BOARD[board]?.scenes ?? [])]
    case 'apps':
      return apps([...REAL_APPS, ...CONNECTED_APPS])
    case 'store':
      return []
    case 'starter':
      return kind.touch
        ? [
            ...byName(STARTER_SAMPLES),
            ...fits.filter((sample) => sample.category === SYSTEM_CATEGORY),
            ...byName(STARTER_TOUCH_SAMPLES),
          ]
        : byName([...STARTER_SAMPLES, ...STARTER_KEYS_SAMPLES])
    case 'interactive':
      return fits.filter((sample) => sample.category !== DEMOS_CATEGORY && interactive(sample))
    case 'paper':
      return byName(DASHBOARD_SCENES)
    case 'everything':
      return fits
  }
}

/** The places a set keeps for layouts, however few it starts with: as many as
 * are made for any one board (`boardLayoutPicks`: the Sticky's and the X4 Pro's two). */
export const LAYOUT_PLACES = 2

export interface PresetPicks {
  /** The samples ticked: the Scene store first, then the preset's that fit. */
  picked: string[]
  /** The preset's samples that did not fit the board's room. */
  noRoom: string[]
}

/** What a preset ticks: the Scene store, then its samples while the board has
 * room for them. The room of the `layouts` ticked is kept, and
 * `LAYOUT_PLACES` places at least, so a preset with those is never a set the
 * board cannot take. `maxScenes`: what
 * a set holds on the release the flasher writes (`standaloneMaxScenes`). `board`:
 * whose own preset 'best' is. */
export function presetPicks(
  key: ScenePresetKey,
  samples: FlasherSample[],
  kind: StandaloneBoardKind,
  maxScenes: number = STANDALONE_MAX_SCENES_BEFORE,
  board = '',
  layouts: readonly FlasherLayout[] = []
): PresetPicks {
  const room = standaloneSceneRoom(kind)
  const store = samples.filter((sample) => sample.store)
  const places = Math.max(LAYOUT_PLACES, layouts.length)
  let bytes = [...store, ...layouts].reduce((sum, entry) => sum + entry.bytes, 0)
  let count = store.reduce((sum, sample) => sum + sample.scenes, 0)
  const picked = store.map((sample) => sample.name)
  const noRoom: string[] = []
  for (const sample of presetCandidates(key, samples, kind, board)) {
    if (picked.includes(sample.name)) {
      continue
    }
    if (bytes + sample.bytes > room.bytes || count + sample.scenes > maxScenes - places) {
      noRoom.push(sample.name)
      continue
    }
    bytes += sample.bytes
    count += sample.scenes
    picked.push(sample.name)
  }
  return { picked, noRoom }
}

/** The preset a board starts on: its own when it has one. */
export function defaultScenePreset(board = ''): ScenePresetKey {
  return BEST_FOR_BOARD[board] ? 'best' : 'starter'
}

export interface PickedScenes {
  samples: FlasherSample[]
  /** The layouts sent with them, a scene each. */
  layouts: FlasherLayout[]
  /** What goes to the board, the layouts included. */
  bytes: number
  /** The picked samples' scenes, the layouts not among them. */
  scenes: number
}

/** The picked samples in the list's order, the Scene store always among them,
 * and the layouts beside them. */
export function pickedScenes(
  samples: FlasherSample[],
  picked: readonly string[],
  layouts: readonly FlasherLayout[] = []
): PickedScenes {
  const chosen = samples.filter((sample) => sample.store || picked.includes(sample.name))
  return {
    samples: chosen,
    layouts: [...layouts],
    bytes: [...chosen, ...layouts].reduce((sum, entry) => sum + entry.bytes, 0),
    scenes: chosen.reduce((sum, sample) => sum + sample.scenes, 0),
  }
}

/** How many scenes go to the board: the picked ones and the layouts. */
export function pickedSceneCount(picked: PickedScenes): number {
  return picked.scenes + picked.layouts.length
}

/** The layouts a board can wear: those made for it (`settings.devices`), and
 * every one made for no board in particular or good on
 * any (`ANY_BOARD_LAYOUTS`). One that needs a newer FrameOS
 * than the release the flasher writes is left out, once that is known. */
export function boardLayouts(
  board: string,
  layouts: readonly FlasherLayout[],
  release: string | null = null
): FlasherLayout[] {
  return layouts.filter(
    (layout) =>
      (layout.devices.length === 0 || layout.devices.includes(board) || ANY_BOARD_LAYOUTS.includes(layout.id)) &&
      (!release || !layout.since || releaseIsSince(release, layout.since))
  )
}

export interface LayoutPicks {
  /** The layouts installed, by name. */
  picked: string[]
  /** The one of them every scene wears, "" for none. */
  worn: string
}

/** The layouts a board starts with: all made for it, the first of them
 * (sampleCatalog.ts `STARTS_WITH`) the default; none for any other board. The
 * Sticky and the X4 Pro get Table of Contents, and Pocket apps beside it; the
 * E1001 to E1004 get reTerminal (docs/scene-layouts.md "Made for a device"). */
export function boardLayoutPicks(
  board: string,
  layouts: readonly FlasherLayout[],
  release: string | null = null
): LayoutPicks {
  const picked = boardLayouts(board, layouts, release)
    .filter((layout) => layout.devices.includes(board))
    .map((layout) => layout.name)
  return { picked, worn: picked[0] ?? '' }
}

/** The share of the board's room "Everything" gives its layouts: all of them
 * on most boards, the small ones where an 8 MB board has room for a few. */
const LAYOUT_SHARE_OF_EVERYTHING = 0.25

/** The layouts a set of scenes starts with, the default among them.
 * "Best for <board>" has those made for the board, and so have scenes ticked
 * by hand (`preset` null). "Everything" has every layout the board can wear,
 * the board's own the default, else Pocket apps. Any other set has one, off its
 * row of `PRESET_LAYOUTS`. */
export function presetLayoutPicks(
  preset: ScenePresetKey | null,
  board: string,
  layouts: readonly FlasherLayout[],
  release: string | null = null
): LayoutPicks {
  const own = boardLayoutPicks(board, layouts, release)
  if (preset === null || preset === 'best') {
    return own
  }
  // Before a board is picked no layout is.
  const offered = board ? boardLayouts(board, layouts, release) : []
  const row = PRESET_LAYOUTS[preset]
    .map((id) => offered.find((layout) => layout.id === id))
    .filter((layout) => layout !== undefined)
  const first =
    row.find((layout) => layout.devices.includes(board)) ?? (ROUND_BOARDS.includes(board) ? undefined : row[0])
  if (preset !== 'everything') {
    return first ? { picked: [first.name], worn: first.name } : { picked: [], worn: '' }
  }
  const worn = own.worn || (first?.name ?? '')
  let room = standaloneSceneRoom(standaloneBoardKind(board)).bytes * LAYOUT_SHARE_OF_EVERYTHING
  // The default first, then the smallest: the most that fit.
  const fits = [...offered]
    .sort((a, b) => Number(b.name === worn) - Number(a.name === worn) || a.bytes - b.bytes)
    .filter((layout) => {
      if (layout.bytes > room) {
        return false
      }
      room -= layout.bytes
      return true
    })
  const picked = offered.filter((layout) => fits.includes(layout)).map((layout) => layout.name)
  return { picked, worn: picked.includes(worn) ? worn : '' }
}

/** The picks once `next` are ticked: the default stays while it is one of
 * them, else it is the first; the first layout ticked is the default, and one
 * ticked beside others leaves "no layout" as it was chosen. */
export function withLayoutsPicked(picks: LayoutPicks, next: readonly string[]): LayoutPicks {
  const keepsNone = picks.worn === '' && picks.picked.length > 0
  return {
    picked: [...next],
    worn: next.includes(picks.worn) || (keepsNone && next.length > 0) ? picks.worn : (next[0] ?? ''),
  }
}

export interface FlasherLayoutGroup {
  title: string
  layouts: FlasherLayout[]
}

/** The picker's groups: the premium layouts (those made for the board, as the
 * Table of Contents is for the Sticky and the X4 Pro), then the desktops, then
 * the layouts around one scene. */
export function flasherLayoutGroups(
  board: string,
  layouts: readonly FlasherLayout[],
  release: string | null = null
): FlasherLayoutGroup[] {
  const offered = boardLayouts(board, layouts, release)
  return [
    { title: 'Premium layouts', layouts: offered.filter((layout) => layout.devices.length > 0) },
    { title: 'Desktops', layouts: offered.filter((layout) => layout.devices.length === 0 && layout.desktop) },
    { title: 'Full screen', layouts: offered.filter((layout) => layout.devices.length === 0 && !layout.desktop) },
  ].filter((group) => group.layouts.length > 0)
}

/** A size as the list says it: KB, or MB from one. */
export function sceneBytesLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`
}

/** Why the picked scenes cannot go on the board, or null. `maxScenes`: what a
 * set holds on the release the flasher writes (`standaloneMaxScenes`). */
export function pickedScenesProblem(
  picked: PickedScenes,
  kind: StandaloneBoardKind,
  samples: FlasherSample[] | null,
  maxScenes: number = STANDALONE_MAX_SCENES_BEFORE
): string | null {
  if (samples === null) {
    return null
  }
  if (pickedSceneCount(picked) > maxScenes) {
    return `A frame holds at most ${maxScenes} scenes. Untick some.`
  }
  const room = standaloneSceneRoom(kind)
  if (picked.bytes > room.bytes) {
    return `These scenes take ${sceneBytesLabel(picked.bytes)}, but the board has room for about ${sceneBytesLabel(
      room.bytes
    )}${room.assumed ? ' (if it has 8 MB of flash)' : ''}. Untick some.`
  }
  return null
}

function sceneIsLayout(scene: Record<string, unknown>): boolean {
  const settings = scene.settings
  return !!settings && typeof settings === 'object' && (settings as Record<string, unknown>).isLayout === true
}

/**
 * The scene set a standalone frame starts with: the picked samples' scenes,
 * the Scene store's first. A board that takes taps gets no `default`: with no
 * scene of its own choosing it opens on the scene switcher, its home. A board
 * of keys alone boots into the first scene that is not the store (a clock, not
 * the shop), or the store when it is all there is.
 *
 * The layouts go right after the Scene store: in the first batch the board
 * stores, so no scene waits for the layout it names. Every scene wears `worn`
 * (a layout scene's id, "" for none), the way a control plane installs one
 * (`layout: {sceneId}` beside the scene, docs/scene-layouts.md "Control
 * planes"); the others are there to change to on the frame.
 */
export function starterSceneSet(
  sampleScenes: readonly (readonly Record<string, unknown>[])[],
  kind: Pick<StandaloneBoardKind, 'touch'>,
  layouts: readonly Record<string, unknown>[] = [],
  worn = ''
): Record<string, unknown>[] {
  const scenes = sampleScenes.flatMap((scenes) => scenes.map((scene) => ({ ...scene })))
  scenes.sort((a, b) => Number(b.id === SCENE_STORE_ID) - Number(a.id === SCENE_STORE_ID))
  const first = kind.touch
    ? null
    : (scenes.find((scene) => scene.id !== SCENE_STORE_ID && !sceneIsLayout(scene)) ?? scenes[0])
  for (const scene of scenes) {
    if (scene === first) {
      scene.default = true
    } else {
      delete scene.default
    }
  }
  if (worn && layouts.some((layout) => layout.id === worn)) {
    for (const scene of scenes) {
      if (!sceneIsLayout(scene)) {
        scene.layout = { sceneId: worn }
      }
    }
  }
  const installed = layouts.map(({ default: _default, ...layout }) => layout)
  scenes.splice(scenes[0]?.id === SCENE_STORE_ID ? 1 : 0, 0, ...installed)
  return scenes
}
