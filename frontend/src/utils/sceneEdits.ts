import type { FrameScene } from '../types'
import { stableJson } from './sceneDiff'

/**
 * Whether an installed copy of a store or repository scene was changed since
 * it was installed. An update writes the source's new version over the whole
 * copy (sceneTemplateUpdate.ts), so nothing takes one along by itself for a
 * scene that was. frameLogic sets `origin.edited` with the first edit, the
 * backend where a scene is changed without this UI (its MCP tool, the code
 * editor on a frame); an install or an update writes it false. A copy with no
 * word is from before this was kept, and is updated as it always was.
 *
 * Self-hosted backends and the on-device admin only: on the cloud an edit is
 * a version of the owner's own scene, or a fork, and no update writes over it.
 */
export function sceneEdited(scene: FrameScene): boolean {
  return scene.origin?.edited === true
}

/** Which version of which source the copy holds; null for a scene of the owner's own. */
export function sceneSourceKey(scene: FrameScene): string | null {
  const origin = scene.origin
  return origin?.version
    ? JSON.stringify([
        origin.storeSceneId ?? origin.repositoryId ?? origin.repositoryUrl,
        origin.templateId ?? origin.templateName,
        origin.sceneId,
        origin.version,
      ])
    : null
}

/**
 * What an update would replace, as text to compare: not what it keeps (the
 * name, the values set on fields, the button map, the layout), nor where the
 * editor drew the nodes. Takes a scene normalized as a save writes it.
 */
export function sceneEditableContent(scene: Partial<FrameScene>): string {
  const { app, nodes, edges, apps, fields, customEvents, settings } = scene
  return stableJson({
    app,
    nodes: [...(nodes ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1)).map(({ id, type, data }) => ({ id, type, data })),
    edges: (edges ?? [])
      .map(({ source, sourceHandle, target, targetHandle }) =>
        [source, sourceHandle ?? '', target, targetHandle ?? ''].join('\n')
      )
      .sort(),
    apps: apps ?? {},
    fields: (fields ?? []).map(({ value: _value, ...field }) => field),
    customEvents: customEvents ?? [],
    settings: settings ?? {},
  })
}
