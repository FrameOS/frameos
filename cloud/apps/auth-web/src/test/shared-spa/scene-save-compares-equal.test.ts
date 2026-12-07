// @vitest-environment jsdom
//
// A save writes a scene's values typed and a graph of one app drawn whole as
// that app (docs/scene-apps.md, "Typed values" and "A scene that is one
// app"). What came back from the save must compare equal to the form it came
// from, or every save leaves the frame "unsaved" (the photos e2e's album
// install, 2026-12-04, its fields written "600" / "true").
import { describe, expect, it } from 'vitest'
import { frameFormKeysEqual, sceneEqualForComparison } from '../../../../../../frontend/src/scenes/frame/frameLogic'
import { sceneOutOfEditor } from '../../../../../../frontend/src/utils/sceneAppConvert'
import { typedSceneValues } from '../../../../../../frontend/src/utils/sceneValues'
import type { FrameScene, FrameType } from '../../../../../../frontend/src/types'

const config = JSON.stringify({ fields: [{ name: 'size', type: 'integer' }] })

function edited(): FrameScene {
  return {
    id: 's',
    name: 'S',
    // A scene that is one app, as the editor holds it: its graph, `app` kept.
    app: 'draw',
    settings: {},
    fields: [
      { name: 'seconds', type: 'float', value: '600' },
      { name: 'landscape', type: 'boolean', value: 'true' },
    ],
    apps: { draw: { sources: { 'app.tsx': 'export default {}', 'config.json': config } } },
    nodes: [
      { id: 'r', type: 'event', position: { x: 0, y: 0 }, data: { keyword: 'render' } },
      { id: 'a', type: 'app', position: { x: 0, y: 200 }, data: { keyword: 'draw', config: {} } },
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
  it('typed and written as one app', () => {
    const saved = sceneOutOfEditor(typedSceneValues(edited()))
    expect((saved as { app?: string }).app).toBe('draw')
    expect(saved.fields?.[0]?.value).toBe(600)
    expect(sceneEqualForComparison(edited(), saved)).toBe(true)
    expect(
      frameFormKeysEqual({ scenes: [edited()] } as Partial<FrameType>, { scenes: [saved] } as Partial<FrameType>)
    ).toBe(true)
  })

  it('and a real edit still differs', () => {
    const saved = sceneOutOfEditor(typedSceneValues(edited()))
    const changed = edited()
    changed.fields![0]!.value = '300'
    expect(sceneEqualForComparison(changed, saved)).toBe(false)
    expect(
      frameFormKeysEqual({ scenes: [changed] } as Partial<FrameType>, { scenes: [saved] } as Partial<FrameType>)
    ).toBe(false)
  })
})
