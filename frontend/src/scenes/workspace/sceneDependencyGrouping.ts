import type { FrameScene, SceneNodeData, FrameId } from '../../types'
import { sortScenesAlphabetically } from '../../utils/sortScenes'
import { sceneChildExpansionKey } from './expansionKeys'
import { sceneNodes } from '../../utils/sceneApp'

export { sortScenesAlphabetically } from '../../utils/sortScenes'

export interface SceneDependencyEntry {
  scene: FrameScene
  key: string
  nested: boolean
}

export interface SceneDependencyGraph {
  childrenBySceneId: Map<string, string[]>
  /** The scenes that show a scene through a scene node (a split's panels), by
   * the shown scene's id: what the list marks a linked scene with. */
  parentsBySceneId: Map<string, FrameScene[]>
  sceneById: Map<string, FrameScene>
}

function sceneChildIds(scene: FrameScene, sceneById: Map<string, FrameScene>): string[] {
  const childIds = new Set<string>()

  for (const node of sceneNodes(scene)) {
    if (node.type !== 'scene') {
      continue
    }
    const childId = (node.data as SceneNodeData | undefined)?.keyword
    if (childId && childId !== scene.id && sceneById.has(childId)) {
      childIds.add(childId)
    }
  }

  return Array.from(childIds)
}

export function buildSceneDependencyGraph(scenes: FrameScene[]): SceneDependencyGraph {
  const sceneById = new Map(scenes.map((scene) => [scene.id, scene]))
  const childrenBySceneId = new Map(scenes.map((scene) => [scene.id, sceneChildIds(scene, sceneById)]))
  const parentsBySceneId = new Map<string, FrameScene[]>()
  for (const scene of scenes) {
    for (const childId of childrenBySceneId.get(scene.id) ?? []) {
      parentsBySceneId.set(childId, [...(parentsBySceneId.get(childId) ?? []), scene])
    }
  }
  return { childrenBySceneId, parentsBySceneId, sceneById }
}

export function buildSceneDependencyEntries({
  childrenBySceneId,
  frameId,
  matchingSceneIds,
  sceneById,
  sceneChildExpansion,
  scenes,
}: {
  childrenBySceneId: Map<string, string[]>
  frameId: FrameId
  matchingSceneIds: Set<string> | null
  sceneById: Map<string, FrameScene>
  sceneChildExpansion: Record<string, boolean>
  scenes: FrameScene[]
}): SceneDependencyEntry[] {
  // Every scene is in the list in its own right, the ones another scene shows
  // (a split's panels) included: a scene put into a split never disappears
  // from the list (they carry a "linked" mark, `SceneLinkedTag`). Expanding a
  // scene that shows others lists them again under it, nested.
  const visibleRootScenes = matchingSceneIds ? scenes.filter((scene) => matchingSceneIds.has(scene.id)) : scenes
  const entries: SceneDependencyEntry[] = []

  const appendScene = (scene: FrameScene, nested: boolean, path: string, visited: Set<string>): void => {
    entries.push({ scene, key: path, nested })
    if (!sceneChildExpansion[sceneChildExpansionKey(frameId, scene.id)]) {
      return
    }

    const nextVisited = new Set(visited)
    nextVisited.add(scene.id)
    const childScenes = (childrenBySceneId.get(scene.id) ?? [])
      .filter((childId) => !nextVisited.has(childId))
      .map((childId) => sceneById.get(childId))
      .filter((childScene): childScene is FrameScene => !!childScene)
    for (const childScene of sortScenesAlphabetically(childScenes)) {
      appendScene(childScene, true, `${path}/${childScene.id}`, nextVisited)
    }
  }

  visibleRootScenes.forEach((scene) => appendScene(scene, false, scene.id, new Set<string>()))
  return entries
}
