// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"). The editor's app editor and file tree are keyed by node, so a
// scene that is one app comes in with the three nodes it stands for and its
// `app` kept beside them (sceneIntoEditor), and goes out as written, `app`
// and no nodes, while those nodes are still its app's (sceneOutOfEditor).
// What is saved, previewed and handed to the AI is always the scene as
// written; the nodes never leave the editor.

import type { FrameScene } from '../types'
import { expandSceneApp, graphIsSceneApp, sceneAppKey } from './sceneApp'

/** The app a scene the editor holds is: its `app`, while its nodes are
 * still that app's; '' for a diagram. */
export function editorSceneApp(scene: Partial<FrameScene> | null | undefined): string {
  const app = scene?.app
  return typeof app === 'string' && graphIsSceneApp(scene, app) ? app : ''
}

/** A scene as the editor holds it: one app with its three nodes, `app` kept. */
export function sceneIntoEditor<T>(scene: T): T {
  const app = sceneAppKey(scene)
  return app ? ({ ...expandSceneApp(scene), app } as T) : scene
}

/** A scene as the editor hands it out (a save, a preview, the AI): one app
 * as written, `app` and no nodes; a diagram as its graph with no `app`. */
export function sceneOutOfEditor<T>(scene: T): T {
  if (!scene || typeof scene !== 'object' || sceneAppKey(scene)) {
    return scene
  }
  const app = editorSceneApp(scene as Partial<FrameScene>)
  if (app) {
    const { nodes: _nodes, edges: _edges, ...rest } = scene as Record<string, unknown>
    return { ...rest, app } as T
  }
  if (!('app' in scene)) {
    return scene
  }
  const { app: _app, ...rest } = scene as Record<string, unknown>
  return rest as T
}
