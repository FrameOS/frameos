// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"): frontend/src/utils/sceneAppConvert.ts. It is held as its graph
// with its `app` kept, goes out as the app, and the scene settings' "Default
// app" sets `app` (none is a diagram).
import { describe, expect, it } from 'vitest'
import { collapsedSceneApp, sceneAppEdges, sceneAppNodes } from '../../../../../../frontend/src/utils/sceneApp'
import {
  defaultAppChoices,
  editorSceneApp,
  sceneIntoEditor,
  sceneOutOfEditor,
  sceneWithDefaultApp,
} from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene } from '../../../../../../frontend/src/types'

function clockApp() {
  const config = { name: 'Clock', fields: [], output: [{ name: 'image', type: 'image' }] }
  return {
    ...config,
    sources: { 'config.json': JSON.stringify(config), 'app.tsx': 'export function get() { return <div /> }' },
  }
}

function graphScene(): FrameScene {
  return {
    id: 's',
    name: 'Big clock',
    fields: [],
    apps: {
      clock: clockApp(),
      helper: { name: 'Helper', output: [{ name: 'text', type: 'string' }], sources: { 'app.ts': '' } },
    },
    nodes: [
      { id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
      { id: 'c', type: 'app', position: { x: 0, y: 0 }, data: { keyword: 'clock', config: {} } },
      { id: 'h', type: 'app', position: { x: 0, y: 0 }, data: { keyword: 'helper', config: {} } },
    ],
    edges: [],
  } as unknown as FrameScene
}

describe("a scene's default app", () => {
  it('is one of its own JavaScript apps that draw an image', () => {
    expect(defaultAppChoices(graphScene())).toEqual([{ key: 'clock', name: 'Clock' }])
    expect(editorSceneApp(graphScene())).toBe('')
  })

  it('set, the scene is that app and saves as it; none, a diagram', () => {
    const set = sceneWithDefaultApp(graphScene(), 'clock')
    expect(editorSceneApp(set)).toBe('clock')
    expect(collapsedSceneApp(set)).toBe('clock')
    const saved = sceneOutOfEditor(set)
    expect(saved).toMatchObject({ app: 'clock' })
    expect('nodes' in saved).toBe(false)

    const diagram = sceneWithDefaultApp(set, '')
    expect('app' in diagram).toBe(false)
    expect(diagram.nodes).toEqual(set.nodes)
    expect(sceneOutOfEditor(diagram)).toEqual(diagram)
  })

  it('stays one app through the editor, and a diagram stays a diagram', () => {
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

    // A graph of that shape that has no default app stays a graph.
    const { app: _app, ...rest } = stored
    const graph = { ...rest, nodes: sceneAppNodes('clock'), edges: sceneAppEdges() } as FrameScene
    expect(sceneOutOfEditor(graph)).toEqual(graph)

    // One app given more nodes is a diagram, and goes out without `app`.
    const grown = {
      ...held,
      nodes: [...(held.nodes ?? []), { id: 'x', type: 'state', position: { x: 0, y: 0 }, data: { keyword: 'x' } }],
    } as FrameScene
    expect(editorSceneApp(grown)).toBe('')
    expect('app' in sceneOutOfEditor(grown)).toBe(false)
  })
})
