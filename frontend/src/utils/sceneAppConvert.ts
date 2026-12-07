// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"). The editor works on graphs, so a scene that is one app comes in
// as the graph it stands for with its `app` kept beside it, which says it is
// one app (sceneIntoEditor), and goes out as the app while its graph is still
// that app's shape (sceneOutOfEditor). scene.json converts between the two:
// to a diagram drops `app`; to one app (oneAppPlan) works out the graph and
// every change a person should hear about before it is done.

import type { AppConfigField, FrameScene, MarkdownField, SceneApp } from '../types'
import {
  collapseSceneApp,
  collapsedSceneApp,
  expandSceneApp,
  sceneAppEdges,
  sceneAppKey,
  sceneAppNodes,
} from './sceneApp'

const ENTRY_FILES = ['app.ts', 'app.tsx', 'app.js', 'app.jsx']

/** An app of the scene's own that the scene can be: JavaScript, with an image out. */
export interface OneAppChoice {
  key: string
  name: string
}

/** The scene as one app, and what that changes, in words. */
export interface OneAppPlan {
  key: string
  scene: {
    app: string
    nodes: NonNullable<FrameScene['nodes']>
    edges: NonNullable<FrameScene['edges']>
    apps: Record<string, SceneApp>
  }
  changes: string[]
}

type AnyNode = { id: string; type?: string; data?: Record<string, any> }
type AnyEdge = { source?: string; target?: string; sourceHandle?: string | null; targetHandle?: string | null }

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

/** The scene as a diagram: its graph, no longer one app. */
export function sceneAsDiagram<T extends Partial<FrameScene>>(scene: T): T {
  const { app: _app, ...rest } = sceneIntoEditor(scene)
  return rest as T
}

/** The scene's own JavaScript apps that draw an image: what it can be made of. */
export function oneAppChoices(scene: Partial<FrameScene> | null | undefined): OneAppChoice[] {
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

/** A key for a new app from the scene's name (`Weather board` → `weatherBoard`). */
export function newOneAppKey(scene: Partial<FrameScene> | null | undefined): string {
  const words = String(scene?.name ?? '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
  let base = words
    .map((word, index) => (index ? word.charAt(0).toUpperCase() + word.slice(1) : word.toLowerCase()))
    .join('')
  if (!/^[a-zA-Z]/.test(base)) {
    base = 'app'
  }
  const apps = scene?.apps ?? {}
  let key = base
  for (let index = 2; apps[key]; index += 1) {
    key = `${base}${index}`
  }
  return key
}

/** A new scene's app: a JSX UI that fills the panel. */
export function newOneApp(name: string): SceneApp {
  const config = {
    name,
    category: 'data',
    description: '',
    version: '1.0.0',
    fields: [],
    output: [{ name: 'image', type: 'image' }],
  }
  return {
    ...config,
    sources: {
      'config.json': `${JSON.stringify(config, null, 2)}\n`,
      'app.tsx': [
        "// The scene: get() returns what the panel shows, laid out with Tailwind's",
        '// classes (the scene guide, "Drawing with JSX").',
        'export function get(app) {',
        '  return (',
        '    <div className="flex items-center justify-center w-full h-full bg-white text-black text-[8vh]">',
        '      Hello',
        '    </div>',
        '  )',
        '}',
        '',
      ].join('\n'),
    },
  } as SceneApp
}

function count(kinds: string[]): string {
  const counts = new Map<string, number>()
  for (const kind of kinds) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts].map(([kind, n]) => `${n} ${kind}`).join(', ')
}

function nodeKind(node: AnyNode): string {
  if (node.type === 'app') {
    return String(node.data?.keyword ?? 'app')
  }
  if (node.type === 'event' || node.type === 'dispatch') {
    return `${node.type} ${node.data?.keyword ?? ''}`.trim()
  }
  return node.type ?? 'node'
}

/** `app` with each field in `values` given that value as its default, in
 * config.json and in the entry; the names it has no field of. */
function withDefaults(app: SceneApp, values: Record<string, unknown>): { app: SceneApp; missing: string[] } {
  const names = Object.keys(values)
  let config: Record<string, any> | null = null
  try {
    const parsed = JSON.parse(app.sources?.['config.json'] ?? '')
    config = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    config = null
  }
  type Field = AppConfigField | MarkdownField
  const fields: Field[] = Array.isArray(config?.fields) ? config!.fields : []
  const named = (field: Field | undefined, name: string): boolean =>
    Boolean(field && 'name' in field && field.name === name)
  const missing = names.filter((name) => !fields.some((field) => named(field, name)))
  if (!config || missing.length === names.length) {
    return { app, missing: names }
  }
  const set = (list: Field[]): Field[] =>
    list.map((field) =>
      field && 'name' in field && field.name in values ? { ...field, value: values[field.name] as any } : field
    )
  const nextConfig = { ...config, fields: set(fields) }
  return {
    app: {
      ...app,
      fields: set(app.fields ?? fields),
      sources: { ...app.sources, 'config.json': `${JSON.stringify(nextConfig, null, 2)}\n` },
    },
    missing,
  }
}

/**
 * The scene as one app, `key` of its own apps (`oneAppChoices`), or a new
 * JSX app when `key` is null. What the graph did beyond `render` → the app →
 * `render/image` stretched is gone, and `changes` says what: the nodes, the
 * inputs wired into the app, the app node's own values (kept as the app's
 * defaults where no scene field of the name would take their place), the
 * picture's placement and the apps no node uses any more.
 */
export function oneAppPlan(scene: Partial<FrameScene>, key: string | null): OneAppPlan {
  const nodes = (scene.nodes ?? []) as AnyNode[]
  const edges = (scene.edges ?? []) as AnyEdge[]
  const changes: string[] = []
  const sceneFields = new Set((scene.fields ?? []).map((field) => field.name))
  const appKey = key ?? newOneAppKey(scene)
  let app = key ? scene.apps?.[key] : newOneApp(scene.name || 'New scene')
  if (!app) {
    throw new Error(`The scene has no app "${key}"`)
  }
  if (!key) {
    changes.push(`A new JSX app, "${appKey}", is added: config.json and app.tsx.`)
  }

  const appNode = key ? nodes.find((node) => node.type === 'app' && node.data?.keyword === key) : undefined
  const imageNode = appNode
    ? nodes.find(
        (node) =>
          node.type === 'app' &&
          node.data?.keyword === 'render/image' &&
          edges.some(
            (edge) => edge.source === appNode.id && edge.target === node.id && edge.targetHandle === 'fieldInput/image'
          )
      )
    : undefined
  const renderNode = nodes.find((node) => node.type === 'event' && node.data?.keyword === 'render')
  const kept = new Set([appNode?.id, imageNode?.id, renderNode?.id].filter(Boolean))

  if (appNode) {
    const values: Record<string, unknown> = { ...(appNode.data?.config ?? {}) }
    const byScene = Object.keys(values).filter((name) => sceneFields.has(name))
    for (const name of byScene) {
      delete values[name]
    }
    if (byScene.length) {
      changes.push(
        `${list(byScene)} ${byScene.length === 1 ? 'was' : 'were'} set on the app's node; the app reads the scene's field of that name instead.`
      )
    }
    if (Object.keys(values).length) {
      const moved = withDefaults(app, values)
      app = moved.app
      const kept = Object.keys(values).filter((name) => !moved.missing.includes(name))
      if (kept.length) {
        changes.push(
          `${list(kept)}, set on the app's node, become${kept.length === 1 ? 's' : ''} the default in config.json.`
        )
      }
      if (moved.missing.length) {
        changes.push(
          `${list(moved.missing)}, set on the app's node, ${moved.missing.length === 1 ? 'is' : 'are'} no field of the app and go.`
        )
      }
    }
    // A field wired from a state node of the same name is what the app reads
    // anyway (docs/scene-apps.md "Fields declared once").
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const rewired = edges
      .filter((edge) => edge.target === appNode.id && edge.targetHandle?.startsWith('fieldInput/'))
      .map((edge) => ({ name: edge.targetHandle!.slice('fieldInput/'.length), from: byId.get(edge.source ?? '') }))
      .filter(({ name, from }) => !(from?.type === 'state' && from.data?.keyword === name && sceneFields.has(name)))
      .map(({ name }) => name)
    const toScene = rewired.filter((name) => sceneFields.has(name))
    const toDefault = rewired.filter((name) => !sceneFields.has(name))
    if (toScene.length) {
      changes.push(
        `${list(toScene)}, wired into the app, ${toScene.length === 1 ? 'reads' : 'read'} the scene's field of that name instead.`
      )
    }
    if (toDefault.length) {
      changes.push(
        `${list(toDefault)}, wired into the app, ${toDefault.length === 1 ? 'takes its' : 'take their'} default instead.`
      )
    }
    if (appNode.data?.cache && Object.keys(appNode.data.cache).length) {
      changes.push("The app node's cache settings go.")
    }
  }

  const placement = imageNode?.data?.config?.placement ?? (imageNode ? 'cover' : 'stretch')
  if (placement !== 'stretch') {
    changes.push(`The picture is stretched over the panel (it was placed "${placement}").`)
  }
  const removed = nodes.filter((node) => !kept.has(node.id))
  if (removed.length) {
    changes.push(`${removed.length} other node${removed.length === 1 ? '' : 's'} go: ${count(removed.map(nodeKind))}.`)
  }
  const unused = Object.entries(scene.apps ?? {})
    .filter(([other]) => other !== appKey)
    .map(([other, entry]) => entry.name || other)
  if (unused.length) {
    changes.push(
      `The scene's other app${unused.length === 1 ? '' : 's'} ${unused.length === 1 ? 'goes' : 'go'}: ${list(unused)}.`
    )
  }

  return {
    key: appKey,
    scene: {
      app: appKey,
      nodes: sceneAppNodes(appKey) as NonNullable<FrameScene['nodes']>,
      edges: sceneAppEdges() as NonNullable<FrameScene['edges']>,
      apps: { [appKey]: app },
    },
    changes,
  }
}

function list(names: string[]): string {
  return names.map((name) => `"${name}"`).join(', ')
}
