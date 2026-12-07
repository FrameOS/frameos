// @vitest-environment jsdom
//
// A scene that is one app in the editor (docs/scene-apps.md): it opens as
// the graph it stands for (sanitizeScene, every way a scene enters the
// form) with its `app` kept, and that graph, after the editor's
// normalisation, is still the shape a save writes back as the app. Every repo sample written as one app
// goes through it.

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { sanitizeScene } from '../../../../../../frontend/src/scenes/frame/frameLogic'
import { collapsedSceneApp, sceneAppKey } from '../../../../../../frontend/src/utils/sceneApp'
import { editorSceneApp, sceneOutOfEditor } from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene } from '../../../../../../frontend/src/types'

const repoScenes = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../repo/scenes')

function compactSamples(): FrameScene[] {
  const found: FrameScene[] = []
  for (const group of ['samples', 'gallery']) {
    for (const folder of readdirSync(join(repoScenes, group))) {
      const path = join(repoScenes, group, folder, 'scenes.json')
      if (!existsSync(path)) continue
      for (const scene of JSON.parse(readFileSync(path, 'utf8')) as FrameScene[]) {
        if (sceneAppKey(scene)) found.push(scene)
      }
    }
  }
  return found
}

describe('a scene that is one app, in the editor', () => {
  const samples = compactSamples()

  it('the repo has samples written as one app', () => {
    expect(samples.length).toBeGreaterThan(50)
  })

  it('opens as its graph and saves as its app again', () => {
    for (const scene of samples) {
      const opened = sanitizeScene(scene, {})
      // Its `app` stays beside the graph: it says the scene is one app.
      expect(opened.app, scene.name).toBe(scene.app)
      expect(opened.nodes?.length, scene.name).toBe(3)
      expect(collapsedSceneApp(opened), scene.name).toBe(scene.app)
      expect(editorSceneApp(opened), scene.name).toBe(scene.app)
      const saved = sceneOutOfEditor(opened)
      expect(saved.nodes, scene.name).toBeUndefined()
      expect(saved.app, scene.name).toBe(scene.app)
      // Opening what was saved gives the same form again.
      expect(sanitizeScene(saved, {}), scene.name).toEqual(opened)
    }
  })

  it('a graph the person changed stays a graph', () => {
    const opened = sanitizeScene(samples[0], {})
    const image = opened.nodes!.find((node) => (node.data as { keyword?: string }).keyword === 'render/image')!
    ;(image.data as { config: Record<string, unknown> }).config.placement = 'cover'
    const saved = sceneOutOfEditor(opened)
    expect(saved.nodes).toEqual(opened.nodes)
    expect('app' in saved).toBe(false)
  })
})
