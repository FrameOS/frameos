// @vitest-environment jsdom
//
// A scene that is one app in the editor (docs/scene-apps.md "In the
// editor"): it opens with the three nodes it stands for (sanitizeScene,
// every way a scene enters the form) and its `app` kept, and goes out as
// written, `app` and no nodes (sceneOutOfEditor). Every repo sample that
// could be written as one app goes through it, written so here.

import { readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readRepoScenes } from '../../../../../../frontend/scripts/repoScenes.mjs'
import { sanitizeScene } from '../../../../../../frontend/src/scenes/frame/frameLogic'
import {
  graphIsSceneApp,
  sceneAppEdges,
  sceneAppKey,
  sceneAppNodes,
} from '../../../../../../frontend/src/utils/sceneApp'
import { editorSceneApp, sceneIntoEditor, sceneOutOfEditor } from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene } from '../../../../../../frontend/src/types'

const repoScenes = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../repo/scenes')

/** The samples whose graph is one of their own apps drawn whole, written as that app. */
function samplesAsOneApp(): FrameScene[] {
  const found: FrameScene[] = []
  for (const group of ['samples', 'gallery']) {
    for (const folder of readdirSync(join(repoScenes, group))) {
      const path = join(repoScenes, group, folder, 'scenes.json')
      if (!existsSync(path)) continue
      for (const scene of readRepoScenes(path) as FrameScene[]) {
        if (sceneAppKey(scene)) {
          found.push(scene)
          continue
        }
        const app = Object.keys(scene.apps ?? {}).find((key) => graphIsSceneApp(scene, key))
        if (app) {
          const { nodes: _nodes, edges: _edges, ...rest } = scene
          found.push({ ...rest, app } as FrameScene)
        }
      }
    }
  }
  return found
}

function clockApp() {
  const config = { name: 'Clock', fields: [], output: [{ name: 'image', type: 'image' }] }
  return {
    ...config,
    sources: { 'config.json': JSON.stringify(config), 'app.tsx': 'export function get() { return <div /> }' },
  }
}

describe('a scene that is one app, in the editor', () => {
  const samples = samplesAsOneApp()

  it('the repo has samples that can be written as one app', () => {
    expect(samples.length).toBeGreaterThan(50)
  })

  it('opens with its three nodes and saves as written again', () => {
    for (const scene of samples) {
      const opened = sanitizeScene(scene, {})
      // Its `app` stays beside the nodes: it says the scene is one app.
      expect(opened.app, scene.name).toBe(scene.app)
      expect(opened.nodes?.length, scene.name).toBe(3)
      expect(editorSceneApp(opened), scene.name).toBe(scene.app)
      const saved = sceneOutOfEditor(opened)
      expect(saved.nodes, scene.name).toBeUndefined()
      expect(saved.edges, scene.name).toBeUndefined()
      expect(saved.app, scene.name).toBe(scene.app)
      // Opening what was saved gives the same form again.
      expect(sanitizeScene(saved, {}), scene.name).toEqual(opened)
    }
  })

  it('nodes changed under it make it a diagram, saved without `app`', () => {
    const opened = sanitizeScene(samples[0], {})
    const image = opened.nodes!.find((node) => (node.data as { keyword?: string }).keyword === 'render/image')!
    ;(image.data as { config: Record<string, unknown> }).config.placement = 'cover'
    expect(editorSceneApp(opened)).toBe('')
    const saved = sceneOutOfEditor(opened)
    expect(saved.nodes).toEqual(opened.nodes)
    expect('app' in saved).toBe(false)
  })

  it('a diagram stays a diagram, whatever its shape', () => {
    const stored = { id: 's', name: 'Clock', app: 'clock', apps: { clock: clockApp() }, fields: [] }
    const held = sceneIntoEditor(stored as unknown as FrameScene)
    expect(held.nodes).toEqual(sceneAppNodes('clock'))
    expect(sceneOutOfEditor(held)).toEqual(stored)
    // Already as written: handed back as it is.
    expect(sceneOutOfEditor(stored)).toBe(stored)

    // The same three nodes on a scene that does not say `app` are a diagram.
    const { app: _app, ...rest } = stored
    const graph = { ...rest, nodes: sceneAppNodes('clock'), edges: sceneAppEdges() }
    expect(editorSceneApp(graph as unknown as FrameScene)).toBe('')
    expect(sceneOutOfEditor(graph)).toEqual(graph)
    expect(sceneIntoEditor(graph)).toBe(graph)
  })
})
