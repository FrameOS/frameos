// A scene's node graph written as one app (docs/graph-to-app.md):
// frontend/src/utils/sceneGraphToApp.ts as the SPA and the cloud run it,
// replaying docs/graph-to-app-fixtures.json. The runtime's test
// (test_graph_to_app.nim) runs the same file in the frame's QuickJS and
// renders every graph both ways; here the scene it makes is held to what a
// plane asks of any scene that is one app.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  GRAPH_APP_KEY,
  GRAPH_TO_APP_FIRST_RUNTIME,
  graphToApp,
} from '../../../../../../frontend/src/utils/sceneGraphToApp'
import { SCENE_APP_FIRST_RUNTIME, sceneAppKey, sceneNodes } from '../../../../../../frontend/src/utils/sceneApp'
import { sceneAppConfigProblem, withAppPermissions } from '../../../../../../frontend/src/utils/sceneAccess'
import { sceneNeedsForScene } from '../../../../../../frontend/src/utils/sceneNeeds'

const fixtures = JSON.parse(
  readFileSync(new URL('../../../../../../docs/graph-to-app-fixtures.json', import.meta.url), 'utf8')
)

describe('docs/graph-to-app-fixtures.json', () => {
  it('needs the runtime that reads a scene that is one app', () => {
    expect(GRAPH_TO_APP_FIRST_RUNTIME).toBe(SCENE_APP_FIRST_RUNTIME)
  })

  for (const testCase of fixtures.written) {
    it(`written: ${testCase.name}`, () => {
      const graph = testCase.scene
      const before = JSON.stringify(graph)
      const { scene, problems } = graphToApp(graph)
      expect(problems).toEqual([])
      // The graph handed in is left as it was.
      expect(JSON.stringify(graph)).toBe(before)
      // A scene that is one app, the app its own.
      expect(sceneAppKey(scene)).toBe(GRAPH_APP_KEY)
      expect(scene.nodes).toBeUndefined()
      expect(scene.edges).toBeUndefined()
      expect(Object.keys(scene.apps)).toEqual([GRAPH_APP_KEY])
      expect(sceneAppConfigProblem(scene)).toBeNull()
      // Everything but the graph and its apps is the scene's still.
      for (const key of Object.keys(graph)) {
        if (!['nodes', 'edges', 'apps', 'app'].includes(key)) expect(scene[key]).toEqual(graph[key])
      }
      const sources = scene.apps[GRAPH_APP_KEY].sources
      expect(typeof (sources['app.ts'] ?? sources['app.tsx'])).toBe('string')
      expect(typeof sources['graph.ts']).toBe('string')
      // Each app a node used is a module (apps/<keyword>, a second node's apps/<keyword>_2) with every file it had.
      for (const node of sceneNodes(graph)) {
        const keyword = node.type === 'app' ? node.data?.keyword : undefined
        const app = keyword ? graph.apps?.[keyword] : undefined
        if (!app) continue
        for (const file of Object.keys(app.sources)) {
          if (file === 'config.json') continue
          const again = new RegExp(`^apps/${keyword}_\\d+/`)
          const kept = Object.keys(sources).filter(
            (name) => name === `apps/${keyword}/${file}` || (again.test(name) && name.endsWith(`/${file}`))
          )
          expect(kept.length).toBeGreaterThan(0)
          for (const name of kept) expect(sources[name].endsWith(app.sources[file])).toBe(true)
        }
      }
      // What a save writes (the permissions read off the code) parses still.
      const saved = withAppPermissions(scene)
      expect(sceneAppConfigProblem(saved)).toBeNull()
      // `permissions`: what the app asks for, as the converter states it and as a save reads it off the code (a
      // camera's still asks for nothing, where its node asked for a shell). `needs`: what the planes read off the
      // app's text (`video`: the backend installs ffmpeg for it).
      if (testCase.permissions) {
        for (const written of [scene, saved]) {
          expect(JSON.parse(written.apps[GRAPH_APP_KEY].sources['config.json']).permissions).toEqual(
            testCase.permissions
          )
        }
      }
      if (testCase.needs) expect(sceneNeedsForScene(scene).filter((need) => need === 'video')).toEqual(testCase.needs)
      // The same graph, the same app.
      expect(graphToApp(JSON.parse(before)).scene).toEqual(scene)
    })
  }

  // `sums`: what the converter says of every written graph (each app's `written`), folded. The frame's own QuickJS
  // folds what it writes of the same graphs (test_stored_graphs.nim) and must get the same: one app, wherever it
  // is written, and the runtime's tests run the app a plane sends.
  it('writes of the corpus what its sums say', () => {
    const fold = (stamps: string[]): string => {
      let h = 0
      for (const stamp of stamps) {
        for (const half of [stamp.slice(0, 8), stamp.slice(8)]) h = (Math.imul(h, 31) + parseInt(half, 16)) >>> 0
      }
      return ('0000000' + h.toString(16)).slice(-8)
    }
    const stamps: { from: string; as: string }[] = fixtures.written.map(
      (testCase: { scene: unknown }) =>
        JSON.parse(graphToApp(testCase.scene).scene.apps[GRAPH_APP_KEY].sources['config.json']).written
    )
    // Stale after a change to the converter: python3 frameos/tools/generate_graph_to_app_fixtures.py
    expect({
      from: fold(stamps.map((stamp) => stamp.from)),
      as: fold(stamps.map((stamp) => stamp.as)),
    }).toEqual(fixtures.sums)
  })

  for (const testCase of fixtures.refused) {
    it(`refused: ${testCase.name}`, () => {
      const { scene, problems } = graphToApp(testCase.scene)
      expect(scene).toBeNull()
      expect([...new Set(problems.map((problem) => problem.kind))].sort()).toEqual([...testCase.kinds].sort())
      for (const problem of problems) expect(problem.message.length).toBeGreaterThan(0)
    })
  }
})

describe('an app that several nodes run', () => {
  const panel = (code: string) => ({ sources: { 'app.ts': code, 'config.json': '{"name": "Panel"}' } })
  const graphWith = (code: string): any => ({
    id: 'panels',
    name: 'Panels',
    apps: { panel: panel(code) },
    nodes: [
      { id: 'render', type: 'event', data: { keyword: 'render' } },
      { id: 'left', type: 'app', data: { keyword: 'render/image', config: { placement: 'top-left' } } },
      { id: 'right', type: 'app', data: { keyword: 'render/image', config: { placement: 'top-right' } } },
      { id: 'a', type: 'app', data: { keyword: 'panel', config: {} } },
      { id: 'b', type: 'app', data: { keyword: 'panel', config: {} } },
    ],
    edges: [
      { id: 'e1', source: 'render', target: 'left', sourceHandle: 'next', targetHandle: 'prev' },
      { id: 'e2', source: 'left', target: 'right', sourceHandle: 'next', targetHandle: 'prev' },
      { id: 'e3', source: 'a', target: 'left', sourceHandle: 'fieldOutput', targetHandle: 'fieldInput/image' },
      { id: 'e4', source: 'b', target: 'right', sourceHandle: 'fieldOutput', targetHandle: 'fieldInput/image' },
    ],
  })
  const modules = (code: string): string[] => {
    const { scene, problems } = graphToApp(graphWith(code))
    expect(problems).toEqual([])
    return Object.keys(scene.apps[GRAPH_APP_KEY].sources).filter((name) => name.startsWith('apps/'))
  }

  it('is written once', () => {
    expect(modules("const G = {}\nexport function get() {\n  return frameos.svg('<svg/>')\n}\n")).toEqual([
      'apps/panel/app.ts',
    ])
  })

  it('is written once a node where a node keeps its own values', () => {
    for (const code of [
      "export function get() {\n  return frameos.recall('n')\n}\n",
      'let made = 0\nexport function get() {\n  return ++made\n}\n',
      'export var made = 0\nexport function get() {\n  return made\n}\n',
    ]) {
      expect(modules(code)).toEqual(['apps/panel/app.ts', 'apps/panel_2/app.ts'])
    }
    // What a comment says keeps nothing.
    expect(modules('/*\nlet it be\n*/\nexport function get() {\n  return 1\n}\n')).toEqual(['apps/panel/app.ts'])
  })
})
