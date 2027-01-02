import { EMBEDDED_PRESETS_WITH_MICROPHONE } from '../../../frontend/src/utils/voiceChat'
import type { FlasherSample } from '../flasher/sampleCatalog'
import { BEST_FOR_BOARD } from '../flasher/scenePicks'
import {
  boardScenePresets,
  defaultScenePreset,
  presetCandidates,
  type ScenePresetKey,
  type StandaloneBoardKind,
} from '../flasher/scenePresets'
import { MAX_STARTER_SCENES, starterPicks, type StarterScene } from './starterScenes'

// The flasher's sets of scenes ("Best for Sticky", "Real Applications",
// "E-paper dashboards": flasher/scenePresets.ts and scenePicks.ts) for a frame
// of a FrameOS Cloud account. There the scenes are the samples built into the
// page, by folder name; a cloud frame gets the Scene store's, by id, on its
// claim code (docs/cloud-frames.md "A3"). A sample is in the store under its
// title, so a set is read off the same lists and each sample looked up there:
// the cloud's Add frame (StarterScenePicker.tsx) offers the sets that way, and
// flash.frameos.net sends a frame it adds to an account what was ticked.
// Layouts are not among them: a cloud frame's are its plane's.

/** The store's scene that is this sample. Anybody can publish a scene called
 * Weather: of two the one by a publisher with a badge, else the one the store
 * lists first (as starterPicks). Null for a sample the store does not carry,
 * or carries as something a new frame is not started with (starterScenesOf). */
export function storeSceneOfSample(
  sample: Pick<FlasherSample, 'title'>,
  scenes: readonly StarterScene[]
): StarterScene | null {
  const named = scenes.filter((scene) => scene.title === sample.title)
  return named.find((scene) => scene.trusted) ?? named[0] ?? null
}

/** The store's scenes for these samples, in their order, no more than a frame holds. */
export function storeScenesOfSamples(
  samples: readonly Pick<FlasherSample, 'title'>[],
  scenes: readonly StarterScene[]
): StarterScene[] {
  const found: StarterScene[] = []
  for (const sample of samples) {
    const scene = storeSceneOfSample(sample, scenes)
    if (scene && !found.includes(scene)) {
      found.push(scene)
    }
  }
  return found.slice(0, MAX_STARTER_SCENES)
}

/** What the sets ask of a board: whether it takes taps and whether it has a
 * microphone (a scene that records goes on no other board), as the flasher's
 * own table says them (standalone.ts `standaloneBoards`) and for the boards
 * that table does not list too (an ESP32-C3, a classic ESP32). */
export function starterBoardKind(board: string, touch: boolean): StandaloneBoardKind {
  return {
    touch,
    fast: null,
    microphone: (EMBEDDED_PRESETS_WITH_MICROPHONE as readonly string[]).includes(board),
    flashSize: null,
  }
}

export interface StarterPreset {
  key: ScenePresetKey
  label: string
  description: string
  /** The store scenes it ticks, in the order the frame gets them. */
  ids: string[]
}

// The flasher's words for a set name its layouts, which a cloud frame is not
// given here.
const descriptions: Partial<Record<ScenePresetKey, (board: string) => string>> = {
  best: (board) =>
    `The real applications, and scenes that work well on the ${BEST_FOR_BOARD[board]?.shortName ?? 'board'} or show what it can do.`,
  starter: () => 'A clock, the weather and a few more.',
  everything: () => 'Every FrameOS sample in the Scene store that runs on this board.',
  store: () => 'Install scenes later from the frame itself, or from here.',
}

/**
 * The sets a new cloud frame is offered, the board's own first ("Best for
 * Sticky"). "A few to start" is the cloud's own few (starterPicks) and is
 * always there; the others are the flasher's, the Scene store first as there,
 * and are left out while the samples are not in (`samples` null) or the store
 * carries none of theirs.
 */
export function starterPresets(
  board: string,
  touch: boolean,
  samples: readonly FlasherSample[] | null,
  scenes: readonly StarterScene[]
): StarterPreset[] {
  const kind = starterBoardKind(board, touch)
  const store = (samples ?? []).filter((sample) => sample.store)
  return boardScenePresets(board).flatMap((preset): StarterPreset[] => {
    const description = descriptions[preset.key]?.(board) ?? preset.description
    if (preset.key === 'starter') {
      return [{ key: preset.key, label: preset.label, description, ids: starterPicks(scenes, touch) }]
    }
    if (!samples) {
      return []
    }
    const ids = storeScenesOfSamples(
      [...store, ...presetCandidates(preset.key, [...samples], kind, board)],
      scenes
    ).map((scene) => scene.id)
    return ids.length > 0 ? [{ key: preset.key, label: preset.label, description, ids }] : []
  })
}

/** The set a board starts on: its own when it is offered one, else the few. */
export function defaultStarterPreset(board: string, presets: readonly StarterPreset[]): ScenePresetKey {
  const own = defaultScenePreset(board)
  return presets.some((preset) => preset.key === own) ? own : 'starter'
}
