// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"): frontend/src/utils/sceneAppConvert.ts. It is held as its graph
// with its `app` kept, goes out as the app, and scene.json converts it to a
// diagram and back, saying what goes before anything does.
import { describe, expect, it } from 'vitest'
import { collapsedSceneApp, sceneAppNodes, sceneAppEdges } from '../../../../../../frontend/src/utils/sceneApp'
import {
  editorSceneApp,
  newOneAppKey,
  oneAppChoices,
  oneAppPlan,
  sceneAsDiagram,
  sceneIntoEditor,
  sceneOutOfEditor,
} from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene } from '../../../../../../frontend/src/types'

const clockConfig = {
  name: 'Clock',
  fields: [
    { name: 'color', type: 'color', label: 'Color', value: '#000000' },
    { name: 'size', type: 'integer', label: 'Size', value: 10 },
  ],
  output: [{ name: 'image', type: 'image' }],
}

function clockApp() {
  return {
    ...clockConfig,
    sources: { 'config.json': JSON.stringify(clockConfig), 'app.tsx': 'export function get() { return <div /> }' },
  }
}

function graphScene(): FrameScene {
  return {
    id: 's',
    name: 'Big clock',
    fields: [{ name: 'size', type: 'integer', label: 'Size', value: 20 }],
    apps: {
      clock: clockApp(),
      helper: { name: 'Helper', output: [{ name: 'text', type: 'string' }], sources: { 'app.ts': '' } },
    },
    nodes: [
      { id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
      {
        id: 'c',
        type: 'app',
        position: { x: 0, y: 0 },
        data: { keyword: 'clock', config: { color: '#ff0000', size: 5 } },
      },
      {
        id: 'i',
        type: 'app',
        position: { x: 0, y: 0 },
        data: { keyword: 'render/image', config: { placement: 'center' } },
      },
      { id: 'h', type: 'app', position: { x: 0, y: 0 }, data: { keyword: 'helper', config: {} } },
      { id: 't', type: 'state', position: { x: 0, y: 0 }, data: { keyword: 'label' } },
    ],
    edges: [
      { id: 'e1', source: 'r', target: 'i', sourceHandle: 'next', targetHandle: 'prev' },
      { id: 'e2', source: 'c', target: 'i', sourceHandle: 'fieldOutput', targetHandle: 'fieldInput/image' },
      { id: 'e3', source: 't', target: 'c', sourceHandle: 'fieldOutput', targetHandle: 'fieldInput/label' },
    ],
  } as unknown as FrameScene
}

describe('Make it one app', () => {
  it("offers the scene's own JavaScript apps that draw an image", () => {
    expect(oneAppChoices(graphScene())).toEqual([{ key: 'clock', name: 'Clock' }])
    expect(editorSceneApp(graphScene())).toBe('')
  })

  it('makes the graph a save writes as the app, and says what goes', () => {
    const scene = graphScene()
    const plan = oneAppPlan(scene, 'clock')
    const converted = { ...scene, ...plan.scene }
    expect(collapsedSceneApp(converted)).toBe('clock')
    expect(editorSceneApp(converted)).toBe('clock')
    expect(sceneOutOfEditor(converted)).toMatchObject({ app: 'clock' })
    expect('nodes' in sceneOutOfEditor(converted)).toBe(false)
    expect(Object.keys(plan.scene.apps)).toEqual(['clock'])
    // The node's color is the app's default now; its size gives way to the
    // scene's field of that name, as it will on the frame.
    const config = JSON.parse(plan.scene.apps.clock?.sources['config.json'] ?? '')
    expect(config.fields.map((field: { value: unknown }) => field.value)).toEqual(['#ff0000', 10])
    expect(plan.changes).toEqual([
      `"size" was set on the app's node; the app reads the scene's field of that name instead.`,
      `"color", set on the app's node, becomes the default in config.json.`,
      `"label", wired into the app, takes its default instead.`,
      `The picture is stretched over the panel (it was placed "center").`,
      '2 other nodes go: 1 helper, 1 state.',
      `The scene's other app goes: "Helper".`,
    ])
  })

  it('starts a scene with no app of its own on a new JSX app', () => {
    const blank = {
      id: 'b',
      name: 'My new scene',
      nodes: [{ id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } }],
      edges: [],
      fields: [],
    } as unknown as FrameScene
    expect(oneAppChoices(blank)).toEqual([])
    expect(newOneAppKey(blank)).toBe('myNewScene')
    const plan = oneAppPlan(blank, null)
    expect(collapsedSceneApp({ ...blank, ...plan.scene })).toBe('myNewScene')
    expect(Object.keys(plan.scene.apps.myNewScene?.sources ?? {}).sort()).toEqual(['app.tsx', 'config.json'])
    expect(plan.changes).toEqual([`A new JSX app, "myNewScene", is added: config.json and app.tsx.`])
  })

  it('keeps a scene that is one app one app through the editor, and a diagram a diagram', () => {
    const stored = {
      id: 's',
      name: 'Clock',
      app: 'clock',
      apps: { clock: clockApp() },
      fields: [],
    } as unknown as FrameScene
    const held = sceneIntoEditor(stored)
    expect(held.nodes).toEqual(sceneAppNodes('clock'))
    expect(editorSceneApp(held)).toBe('clock')
    expect(sceneOutOfEditor(held)).toEqual(stored)
    expect(sceneOutOfEditor(stored)).toBe(stored)

    // Converted to a diagram it stays one, shape and all.
    const diagram = sceneAsDiagram(held)
    expect('app' in diagram).toBe(false)
    expect(editorSceneApp(diagram)).toBe('')
    expect(sceneOutOfEditor(diagram)).toEqual(diagram)

    // So does a graph of that shape that nobody made one app.
    const { app: _app, ...rest } = stored
    const graph = { ...rest, nodes: sceneAppNodes('clock'), edges: sceneAppEdges() } as FrameScene
    expect(sceneOutOfEditor(graph as unknown as FrameScene)).toEqual(graph)

    // One app given more nodes is a diagram, and goes out without `app`.
    const grown = {
      ...held,
      nodes: [...(held.nodes ?? []), { id: 'x', type: 'state', position: { x: 0, y: 0 }, data: { keyword: 'x' } }],
    } as FrameScene
    expect(editorSceneApp(grown)).toBe('')
    expect('app' in sceneOutOfEditor(grown)).toBe(false)
  })
})
