// A scene that is one app (docs/scene-apps.md). No imports at all: the
// cloud's store and the frame hub, which compiles it, read this too.
//
// `"app": "<key>"` naming an object entry of the scene's own `apps`, and no
// nodes. The runtime runs it as that app; what it stands for, for a reader
// that asks about nodes and for a runtime too old to read `app`, is the
// graph `render` -> `image` (render/image, stretched) <- `app`.
// docs/scene-app-fixtures.json pins that graph, which scenes are one app
// and what each runtime is sent; the runtime (frameos/src/frameos/scene_app.nim)
// and the backend (backend/app/utils/scene_app.py) replay it too.
//
// A reader of a scene's nodes asks `sceneNodes` / `sceneEdges`, never
// `scene.nodes`: a scene that is one app has none. The scene says it is one
// app; nothing here takes a graph for one by its shape.

/** The first runtime that reads `app` (#1268); an older one is sent the graph. */
export const SCENE_APP_FIRST_RUNTIME = '2026.12.3'

type JsonObject = Record<string, any>

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function sceneAppNodes(app: string): any[] {
  return [
    { id: 'render', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
    { id: 'app', type: 'app', position: { x: 0, y: 200 }, data: { keyword: app, config: {} } },
    {
      id: 'image',
      type: 'app',
      position: { x: 300, y: 0 },
      data: { keyword: 'render/image', config: { placement: 'stretch' } },
    },
  ]
}

export function sceneAppEdges(): any[] {
  return [
    {
      id: 'render-image',
      type: 'appNodeEdge',
      source: 'render',
      target: 'image',
      sourceHandle: 'next',
      targetHandle: 'prev',
    },
    {
      id: 'app-image',
      type: 'codeNodeEdge',
      source: 'app',
      target: 'image',
      sourceHandle: 'fieldOutput',
      targetHandle: 'fieldInput/image',
    },
  ]
}

/** The key of the app a scene is, '' for a scene of nodes (or anything else). */
export function sceneAppKey(scene: unknown): string {
  if (!isObject(scene)) {
    return ''
  }
  const app = scene.app
  if (typeof app !== 'string' || !app) {
    return ''
  }
  if (Array.isArray(scene.nodes) && scene.nodes.length > 0) {
    return ''
  }
  const apps = scene.apps
  if (!isObject(apps) || !isObject(apps[app])) {
    return ''
  }
  return app
}

/** A scene's nodes: those of the graph it stands for when it is one app. */
export function sceneNodes(scene: unknown): any[] {
  const app = sceneAppKey(scene)
  if (app) {
    return sceneAppNodes(app)
  }
  const nodes = isObject(scene) ? scene.nodes : undefined
  return Array.isArray(nodes) ? nodes : []
}

export function sceneEdges(scene: unknown): any[] {
  if (sceneAppKey(scene)) {
    return sceneAppEdges()
  }
  const edges = isObject(scene) ? scene.edges : undefined
  return Array.isArray(edges) ? edges : []
}

/** `scene` as its graph when it is one app (a new object, `app` dropped); anything else as it is. */
export function expandSceneApp<T>(scene: T): T {
  const app = sceneAppKey(scene)
  if (!app) {
    return scene
  }
  const { app: _app, ...rest } = scene as JsonObject
  return { ...rest, nodes: sceneAppNodes(app), edges: sceneAppEdges() } as T
}

/** The scenes with each one app as its graph; the same array when none is. */
export function expandSceneApps<T>(scenes: T[]): T[] {
  if (!Array.isArray(scenes) || !scenes.some((scene) => sceneAppKey(scene))) {
    return scenes
  }
  return scenes.map((scene) => expandSceneApp(scene))
}

/**
 * The scenes a browser preview runtime is handed, as JSON. That runtime is a
 * release's (the cloud pins one) and may be from before `app`, which it
 * would read as a scene with no nodes and draw blank: a scene that is one
 * app goes as the graph it stands for, which every runtime draws the same.
 * Every caller that posts `scenesJson` to the preview worker goes through
 * this (the render check, the frame's live preview, the AI evals).
 */
export function scenesJsonForPreviewRuntime(scenes: unknown[]): string {
  return JSON.stringify(expandSceneApps(scenes))
}

function noKeys(value: unknown): boolean {
  return value === undefined || value === null || (isObject(value) && Object.keys(value).length === 0)
}

function onlyKeys(data: JsonObject, keys: string[]): boolean {
  return Object.keys(data).every((key) => keys.includes(key))
}

function isZero(value: unknown): boolean {
  return value === 0 || value === '0'
}

/** The app whose graph (above, up to node ids and positions) a scene's nodes
 * and edges are, '' for any other graph. Only `graphIsSceneApp` asks. */
function appOfGraph(scene: unknown): string {
  if (!isObject(scene) || sceneAppKey(scene)) {
    return ''
  }
  const { nodes, edges } = scene
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length !== 3 || edges.length !== 2) {
    return ''
  }
  const apps = isObject(scene.apps) ? scene.apps : {}
  let event: JsonObject | undefined
  let app: JsonObject | undefined
  let image: JsonObject | undefined
  for (const node of nodes) {
    const data = isObject(node) ? node.data : undefined
    if (!isObject(data)) {
      return ''
    }
    const keyword = data.keyword
    if (node.type === 'event') {
      if (event || keyword !== 'render' || !onlyKeys(data, ['keyword', 'config']) || !noKeys(data.config)) {
        return ''
      }
      event = node
    } else if (node.type === 'app' && keyword === 'render/image') {
      if (image || !onlyKeys(data, ['keyword', 'config'])) {
        return ''
      }
      const config = data.config
      if (!isObject(config) || config.placement !== 'stretch') {
        return ''
      }
      for (const [key, value] of Object.entries(config)) {
        if (key === 'placement' || (key === 'blendMode' && value === 'normal')) {
          continue
        }
        if ((key === 'offsetX' || key === 'offsetY') && isZero(value)) {
          continue
        }
        return ''
      }
      image = node
    } else if (node.type === 'app') {
      if (app || !onlyKeys(data, ['keyword', 'config']) || !noKeys(data.config)) {
        return ''
      }
      if (typeof keyword !== 'string' || !isObject(apps[keyword])) {
        return ''
      }
      app = node
    } else {
      return ''
    }
  }
  if (!event || !app || !image) {
    return ''
  }
  const wanted = new Set([
    JSON.stringify([event.id, image.id, 'next', 'prev']),
    JSON.stringify([app.id, image.id, 'fieldOutput', 'fieldInput/image']),
  ])
  const found = new Set<string>()
  for (const edge of edges) {
    if (!isObject(edge)) {
      return ''
    }
    found.add(JSON.stringify([edge.source, edge.target, edge.sourceHandle, edge.targetHandle]))
  }
  if (found.size !== wanted.size || [...found].some((key) => !wanted.has(key))) {
    return ''
  }
  return app.data.keyword
}

/**
 * Whether the nodes and edges of a scene that says it is `app` are still the
 * graph `app` stands for. The editor works on that graph (its app editor is
 * keyed by node) and asks this before it writes the scene as one app again:
 * a scene whose graph was changed under it (the AI, the JSON panel) is saved
 * as the diagram it now is. Never asked of a scene that does not say `app`.
 */
export function graphIsSceneApp(scene: unknown, app: string): boolean {
  return Boolean(app) && appOfGraph(scene) === app
}
