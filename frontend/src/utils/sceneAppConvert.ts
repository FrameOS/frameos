// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"). The editor works on graphs, so a scene that is one app comes in
// as the graph it stands for with its `app` kept beside it, which says it is
// one app (sceneIntoEditor), and goes out as the app while its graph is still
// that app's shape (sceneOutOfEditor). The scene settings' "Default app" sets
// `app` (sceneWithDefaultApp); none is a diagram.

import type { FrameScene, SceneApp } from '../types'
import {
  collapseSceneApp,
  collapsedSceneApp,
  expandSceneApp,
  sceneAppEdges,
  sceneAppKey,
  sceneAppNodes,
} from './sceneApp'

const ENTRY_FILES = ['app.ts', 'app.tsx', 'app.js', 'app.jsx']

/** An app of the scene's own that can be its default app: JavaScript, with an image out. */
export interface DefaultAppChoice {
  key: string
  name: string
}

/** The app a scene the editor holds is: its `app`, while its graph is that
 * app's shape; '' for a diagram. */
export function editorSceneApp(scene: Partial<FrameScene> | null | undefined): string {
  const app = scene?.app
  return typeof app === 'string' && app && collapsedSceneApp(scene) === app ? app : ''
}

/** A scene as the editor holds it: one app as its graph, `app` kept. */
export function sceneIntoEditor<T>(scene: T): T {
  const app = sceneAppKey(scene)
  return app ? ({ ...expandSceneApp(scene), app } as T) : scene
}

/** A scene as the editor hands it out (a save, a preview, the AI): one app
 * as the app, a diagram as its graph with no `app`. */
export function sceneOutOfEditor<T>(scene: T): T {
  if (!scene || typeof scene !== 'object' || sceneAppKey(scene)) {
    return scene
  }
  if (editorSceneApp(scene as Partial<FrameScene>)) {
    return collapseSceneApp(scene)
  }
  if (!('app' in scene)) {
    return scene
  }
  const { app: _app, ...rest } = scene as Record<string, unknown>
  return rest as T
}

/** The scene's own JavaScript apps that draw an image: what its default app can be. */
export function defaultAppChoices(scene: Partial<FrameScene> | null | undefined): DefaultAppChoice[] {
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

/** The scene with `app` as its default app: that app drawn over the whole
 * panel, every other node gone. '' makes it a diagram of the graph it has. */
export function sceneWithDefaultApp<T extends Partial<FrameScene>>(scene: T, app: string): T {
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
