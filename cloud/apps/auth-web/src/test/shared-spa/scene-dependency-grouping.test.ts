// @vitest-environment jsdom
// The frames home, the split editor's picker and the Schedule list one scene
// per tile through buildSceneDependencyEntries. A scene another scene shows
// (a split's panel) stays in the list in its own right and is marked linked:
// a split made from two saved scenes once took both out of the list.
import { describe, expect, it } from 'vitest'
import type { FrameScene } from '../../../../../../frontend/src/types'
import {
  buildSceneDependencyEntries,
  buildSceneDependencyGraph,
} from '../../../../../../frontend/src/scenes/workspace/sceneDependencyGrouping'
import { sceneLinkedLabel, sceneLinkedTitle } from '../../../../../../frontend/src/scenes/workspace/SceneLinkedTag'
import { sceneChildExpansionKey } from '../../../../../../frontend/src/scenes/workspace/workspaceLogic'

function scene(id: string, name: string, children: string[] = []): FrameScene {
  return {
    id,
    name,
    nodes: children.map((keyword, index) => ({
      id: `${id}-node-${index}`,
      type: 'scene',
      position: { x: 0, y: 0 },
      data: { keyword, config: {} },
    })),
    edges: [],
  } as unknown as FrameScene
}

const clock = scene('clock', 'Clock')
const weather = scene('weather', 'Weather')
const split = scene('split', 'Split screen', ['clock', 'weather'])
const dashboard = scene('dashboard', 'Dashboard', ['clock'])

function entries(scenes: FrameScene[], options: { expanded?: string[]; matching?: string[] } = {}) {
  const { childrenBySceneId, sceneById } = buildSceneDependencyGraph(scenes)
  return buildSceneDependencyEntries({
    childrenBySceneId,
    frameId: 1,
    matchingSceneIds: options.matching ? new Set(options.matching) : null,
    sceneById,
    sceneChildExpansion: Object.fromEntries(
      (options.expanded ?? []).map((id) => [sceneChildExpansionKey(1, id), true])
    ),
    scenes,
  }).map(({ scene, nested }) => `${nested ? '  ' : ''}${scene.id}`)
}

describe('scene dependency grouping', () => {
  it('keeps the scenes a split shows in the list', () => {
    expect(entries([clock, split, weather])).toEqual(['clock', 'split', 'weather'])
  })

  it('lists them again under the split when it is expanded', () => {
    expect(entries([clock, split, weather], { expanded: ['split'] })).toEqual([
      'clock',
      'split',
      '  clock',
      '  weather',
      'weather',
    ])
  })

  it('finds a linked scene by search on its own', () => {
    expect(entries([clock, split, weather], { matching: ['weather'] })).toEqual(['weather'])
  })

  it('knows every scene that shows a scene', () => {
    const { parentsBySceneId } = buildSceneDependencyGraph([clock, dashboard, split, weather])
    expect(parentsBySceneId.get('clock')?.map((parent) => parent.id)).toEqual(['dashboard', 'split'])
    expect(parentsBySceneId.get('weather')?.map((parent) => parent.id)).toEqual(['split'])
    expect(parentsBySceneId.has('split')).toBe(false)
  })

  it('survives scenes that show each other', () => {
    const a = scene('a', 'A', ['b'])
    const b = scene('b', 'B', ['a'])
    expect(entries([a, b], { expanded: ['a', 'b'] })).toEqual(['a', '  b', 'b', '  a'])
  })

  it('names the scenes a linked scene is in', () => {
    expect(sceneLinkedLabel([split])).toBe('In Split screen')
    expect(sceneLinkedLabel([dashboard, split])).toBe('In 2 scenes')
    expect(sceneLinkedTitle([dashboard, split])).toContain('Dashboard, Split screen')
  })
})
