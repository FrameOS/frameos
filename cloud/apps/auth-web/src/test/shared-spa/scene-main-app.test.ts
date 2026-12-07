// The scene settings' "Main app" (docs/scene-apps.md "In the editor"):
// frontend/src/utils/sceneAppConvert.ts. Which of a scene's own apps is the
// scene; none is a diagram; choosing one on a diagram drops the diagram.
import { describe, expect, it } from 'vitest'
import { sceneAppEdges, sceneAppNodes } from '../../../../../../frontend/src/utils/sceneApp'
import {
  editorSceneApp,
  mainAppChoices,
  sceneOutOfEditor,
  sceneWithMainApp,
} from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene } from '../../../../../../frontend/src/types'

function imageApp(name: string) {
  const config = { name, fields: [], output: [{ name: 'image', type: 'image' }] }
  return {
    ...config,
    sources: { 'config.json': JSON.stringify(config), 'app.tsx': 'export function get() { return <div /> }' },
  }
}

/** A diagram with two apps that draw, one that does not, and a state node. */
function diagram(): FrameScene {
  return {
    id: 's',
    name: 'Big clock',
    fields: [],
    apps: {
      clock: imageApp('Clock'),
      weather: imageApp('Weather'),
      helper: { name: 'Helper', output: [{ name: 'text', type: 'string' }], sources: { 'app.ts': '' } },
    },
    nodes: [
      { id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
      { id: 'c', type: 'app', position: { x: 0, y: 0 }, data: { keyword: 'clock', config: { size: 3 } } },
      { id: 'h', type: 'app', position: { x: 0, y: 0 }, data: { keyword: 'helper', config: {} } },
      { id: 'x', type: 'state', position: { x: 0, y: 0 }, data: { keyword: 'zone' } },
    ],
    edges: [{ id: 'e', source: 'x', target: 'c', sourceHandle: 'stateOutput', targetHandle: 'fieldInput/zone' }],
  } as unknown as FrameScene
}

describe("a scene's main app", () => {
  it('can be any of its own JavaScript apps that draw an image', () => {
    expect(mainAppChoices(diagram())).toEqual([
      { key: 'clock', name: 'Clock' },
      { key: 'weather', name: 'Weather' },
    ])
    expect(mainAppChoices(null)).toEqual([])
    // A diagram has none.
    expect(editorSceneApp(diagram())).toBe('')
  })

  it('chosen on a diagram: the scene is that app, and the diagram is gone', () => {
    const set = sceneWithMainApp(diagram(), 'clock')
    expect(editorSceneApp(set)).toBe('clock')
    expect(set.nodes).toEqual(sceneAppNodes('clock'))
    expect(set.edges).toEqual(sceneAppEdges())
    // Its other apps stay, so another can be chosen.
    expect(Object.keys(set.apps ?? {})).toEqual(['clock', 'weather', 'helper'])
    const saved = sceneOutOfEditor(set)
    expect(saved).toMatchObject({ app: 'clock' })
    expect('nodes' in saved).toBe(false)
    expect('edges' in saved).toBe(false)
  })

  it('another of its apps can be chosen', () => {
    const other = sceneWithMainApp(sceneWithMainApp(diagram(), 'clock'), 'weather')
    expect(editorSceneApp(other)).toBe('weather')
    expect(sceneOutOfEditor(other)).toMatchObject({ app: 'weather' })
  })

  it('none: a diagram again, of the three nodes it was', () => {
    const set = sceneWithMainApp(diagram(), 'clock')
    const back = sceneWithMainApp(set, '')
    expect('app' in back).toBe(false)
    expect(editorSceneApp(back)).toBe('')
    expect(back.nodes).toEqual(set.nodes)
    // Saved as the diagram it is: no `app`, its nodes kept.
    expect(sceneOutOfEditor(back)).toEqual(back)
  })

  it('none on a stored one-app scene gives it the nodes it stands for', () => {
    const stored = { id: 's', name: 'Clock', app: 'clock', apps: { clock: imageApp('Clock') } } as unknown as FrameScene
    const back = sceneWithMainApp(stored, '')
    expect('app' in back).toBe(false)
    expect(back.nodes).toEqual(sceneAppNodes('clock'))
    expect(back.edges).toEqual(sceneAppEdges())
  })

  it('none on a diagram changes nothing', () => {
    expect(sceneWithMainApp(diagram(), '')).toEqual(diagram())
  })
})
