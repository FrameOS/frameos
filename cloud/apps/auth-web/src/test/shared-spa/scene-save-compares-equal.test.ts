// @vitest-environment jsdom
//
// A save writes a scene's values typed (docs/scene-guide.md "Fields and
// state", sceneValues.ts). What came back from the save must compare equal
// to the form it came from, or every save leaves the frame "unsaved" (the
// photos e2e's album install, 2026-12-04, its fields written "600" / "true").
import { describe, expect, it } from 'vitest'
import { frameFormKeysEqual, sceneEqualForComparison } from '../../../../../../frontend/src/scenes/frame/frameLogic'
import { typedSceneValues } from '../../../../../../frontend/src/utils/sceneValues'
import { sceneAppEdges, sceneAppNodes } from '../../../../../../frontend/src/utils/sceneApp'
import { sceneOutOfEditor } from '../../../../../../frontend/src/utils/sceneAppConvert'
import type { FrameScene, FrameType } from '../../../../../../frontend/src/types'

const config = JSON.stringify({ fields: [{ name: 'size', type: 'integer' }] })

function edited(): FrameScene {
  return {
    id: 's',
    name: 'S',
    settings: {},
    fields: [
      { name: 'seconds', type: 'float', value: '600' },
      { name: 'landscape', type: 'boolean', value: 'true' },
    ],
    apps: { draw: { sources: { 'app.tsx': 'export default {}', 'config.json': config } } },
    nodes: [
      { id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
      { id: 'a', type: 'app', position: { x: 0, y: 200 }, data: { keyword: 'draw', config: { size: '12' } } },
      {
        id: 'i',
        type: 'app',
        position: { x: 300, y: 0 },
        data: { keyword: 'render/image', config: { placement: 'stretch' } },
      },
    ],
    edges: [
      { id: 'e1', type: 'appNodeEdge', source: 'r', target: 'i', sourceHandle: 'next', targetHandle: 'prev' },
      {
        id: 'e2',
        type: 'codeNodeEdge',
        source: 'a',
        target: 'i',
        sourceHandle: 'fieldOutput',
        targetHandle: 'fieldInput/image',
      },
    ],
  } as unknown as FrameScene
}

describe('a saved scene compares equal to the form it came from', () => {
  it('its values typed', () => {
    const saved = typedSceneValues(edited())
    expect(saved.fields?.[0]?.value).toBe(600)
    expect(saved.fields?.[1]?.value).toBe(true)
    expect((saved.nodes?.[1]?.data as { config?: Record<string, unknown> }).config?.size).toBe(12)
    expect(sceneEqualForComparison(edited(), saved)).toBe(true)
    expect(
      frameFormKeysEqual({ scenes: [edited()] } as Partial<FrameType>, { scenes: [saved] } as Partial<FrameType>)
    ).toBe(true)
  })

  it('a scene that is one app: the three nodes the editor holds are the scene as written', () => {
    const held = {
      ...edited(),
      app: 'draw',
      nodes: sceneAppNodes('draw'),
      edges: sceneAppEdges(),
    } as unknown as FrameScene
    const saved = sceneOutOfEditor(typedSceneValues(held))
    expect((saved as { app?: string }).app).toBe('draw')
    expect(saved.nodes).toBeUndefined()
    expect(sceneEqualForComparison(held, saved)).toBe(true)
    expect(
      frameFormKeysEqual({ scenes: [held] } as Partial<FrameType>, { scenes: [saved] } as Partial<FrameType>)
    ).toBe(true)
  })

  it('and a real edit still differs', () => {
    const saved = typedSceneValues(edited())
    const changed = edited()
    changed.fields![0]!.value = '300'
    expect(sceneEqualForComparison(changed, saved)).toBe(false)
    expect(
      frameFormKeysEqual({ scenes: [changed] } as Partial<FrameType>, { scenes: [saved] } as Partial<FrameType>)
    ).toBe(false)
  })
})
