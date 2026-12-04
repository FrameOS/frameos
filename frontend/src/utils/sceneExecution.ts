import type { FrameScene, FrameSceneSettings } from '../types'

/**
 * Every scene is interpreted: compiled scenes were removed in FrameOS
 * 2026.12.0. Writers keep stamping `execution: 'interpreted'` because older
 * runtimes read it; an old `'compiled'` stamp reads as interpreted too, and a
 * scene that still carries Nim (`sceneCarriesNim`) renders what the
 * interpreter can until it is converted. Mirrors `normalize_scene_execution`
 * on the backend (docs/scene-nim-fixtures.json).
 */
export function normalizeSceneExecution(
  _scene?: Partial<FrameScene> | null
): NonNullable<FrameSceneSettings['execution']> {
  return 'interpreted'
}

/** The FrameOS release that removed compiled scenes. */
export const compiledScenesRemovedIn = '2026.12.0'

/** The hosted Nim → JavaScript converter (docs/nim-to-js-conversion.md). */
export const nimConverterUrl = 'https://scenes.frameos.net/nim-converter'

/** What a surface says about a scene that still carries Nim. */
export const carriesNimMessage =
  `This scene carries Nim that FrameOS no longer runs (compiled scenes were removed in FrameOS ${compiledScenesRemovedIn}): ` +
  'its Nim code nodes and Nim apps do nothing until the scene is converted. Everything else runs.'

/** The frame-level banner's sentence for `count` scenes that carry Nim. */
export function nimScenesBannerMessage(count: number): string {
  return (
    `${count === 1 ? 'One scene carries' : `${count} scenes carry`} Nim that FrameOS no longer runs ` +
    `(compiled scenes were removed in FrameOS ${compiledScenesRemovedIn}). ` +
    `${count === 1 ? 'It shows' : 'They show'} what the interpreter can until converted.`
  )
}
