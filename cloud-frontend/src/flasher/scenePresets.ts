import type { FlasherSample } from './sampleCatalog'
import { BEST_FOR_BOARD, CONNECTED_APPS, DASHBOARD_SCENES, REAL_APPS } from './scenePicks'

// The sets of scenes a new frame is offered ("Best for Sticky", "Real
// Applications", "E-paper dashboards": cloud/docs/flasher.md "The scenes to
// start with") and the samples each ticks on a board. A module of its own, as
// touchPresets.ts is: the cloud's Add frame offers the same sets
// (components/starterPresets.ts), and standalone.ts's board tables reach the
// shared workspace components, which auth-web's strict typecheck does not
// take. standalone.ts hands all of it on, so the flasher reads it there.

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
export function presetCandidates(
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

/** The preset a board starts on: its own when it has one. */
export function defaultScenePreset(board = ''): ScenePresetKey {
  return BEST_FOR_BOARD[board] ? 'best' : 'starter'
}
