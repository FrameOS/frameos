// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"). The editor's app editor and file tree are keyed by node, so a
// scene that is one app comes in with the three nodes it stands for and its
// `app` kept beside them (sceneIntoEditor), and goes out as written, `app`
// and no nodes, while those nodes are still its app's (sceneOutOfEditor).
// What is saved, previewed and handed to the AI is always the scene as
// written; the nodes never leave the editor. The scene settings' "Main app"
// says which of a scene's apps is the scene (sceneWithMainApp); none is a
// diagram.

import type { FrameScene, SceneApp } from '../types'
import { expandSceneApp, graphIsSceneApp, sceneAppEdges, sceneAppKey, sceneAppNodes } from './sceneApp'

const ENTRY_FILES = ['app.ts', 'app.tsx', 'app.js', 'app.jsx']

/** An app of the scene's own that can be its main app: JavaScript, with an image out. */
export interface MainAppChoice {
  key: string
  name: string
}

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

/** The scene's own JavaScript apps that draw an image: what its main app can be. */
export function mainAppChoices(scene: Partial<FrameScene> | null | undefined): MainAppChoice[] {
  return Object.entries(scene?.apps ?? {})
    .filter(([, app]) => drawsImage(app))
    .map(([key, app]) => ({ key, name: app.name || key }))
}

function drawsImage(app: SceneApp | undefined): boolean {
  const sources = app?.sources ?? {}
  return (
    ENTRY_FILES.some((file) => typeof sources[file] === 'string') &&
    (app?.output ?? []).some((output) => output?.type === 'image')
  )
}

/**
 * The scene the editor holds, with `app` as its main app: the scene is that
 * app drawn over the whole panel, and whatever else its diagram held (other
 * nodes, their settings, the edges) is gone. '' makes it a diagram: of the
 * three nodes it had as one app, so it draws the same, or of the graph it
 * already is. Its `apps` stay either way, so another can be chosen.
 */
export function sceneWithMainApp<T extends Partial<FrameScene>>(scene: T, app: string): T {
  const { app: _app, ...rest } = sceneIntoEditor(scene)
  if (!app) {
    return rest as T
  }
  return {
    ...rest,
    app,
    nodes: sceneAppNodes(app) as NonNullable<FrameScene['nodes']>,
    edges: sceneAppEdges() as NonNullable<FrameScene['edges']>,
  } as T
}
