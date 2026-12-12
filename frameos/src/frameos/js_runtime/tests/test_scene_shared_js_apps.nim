## A scene's app runs in the scene's own context: one QuickJS a scene. The
## app keeps its own modules (behind its prefix), its `app` object and its
## handlers; `globalThis` is the scene's. Where there is room the context is
## in a runtime of the scene's own, and on an 8 MB board a realm of one
## shared runtime. Its own process, so the shared runtime starts empty.

import std/[json, strutils, tables, unittest]
import pixie
import frameos/interpreter
import frameos/js_runtime/runtime
import frameos/js_runtime/app_runtime
import frameos/js_runtime/burrito
import frameos/types
import frameos/utils/memory

var logs: seq[JsonNode]

proc jsApp(name, util, app: string): JsonNode =
  %*{"sources": {
    "config.json": """{"name": """ & escapeJson(name) & """, "category": "data",
      "fields": [], "output": [{"name": "image", "type": "image"}]}""",
    "util.ts": util,
    "app.ts": app}}

const CountingApp = """
import { name } from './util'
let n = 0
export function get(app: FrameOSApp) {
  n++
  globalThis.calls = (globalThis.calls | 0) + 1
  frameos.setState('said', name + n)
  return frameos.canvas()
}
"""

proc started(sceneId: string, app: JsonNode): InterpretedFrameScene =
  var uploaded = getUploadedInterpretedScenes()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%*[{"id": sceneId,
      "name": sceneId, "app": "main", "nodes": [], "edges": [],
      "settings": {"refreshInterval": 60, "backgroundColor": "#000000"},
      "apps": {"main": app}}]), SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  let config = FrameConfig(width: 8, height: 6, rotate: 0, scalingMode: "cover", saveAssets: %*false)
  let logger = Logger(enabled: true, log: proc(payload: JsonNode) = logs.add(payload),
    enable: proc() = discard, disable: proc() = discard)
  InterpretedFrameScene(interpreter.init(sceneId.SceneId, config, logger, %*{}))

proc draw(scene: InterpretedFrameScene) =
  discard render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: true,
    image: newImage(8, 6), loopIndex: 0, loopKey: ".", nextSleep: -1))

proc said(scene: InterpretedFrameScene): string =
  ## What the scene's app says at a render.
  scene.draw()
  scene.state{"said"}.getStr()

proc runtimeOf(scene: InterpretedFrameScene): JsAppRuntime =
  DynamicJsApp(scene.appsByNodeId[scene.appNode]).runtime

proc counting(sceneId: string, name = "A"): InterpretedFrameScene =
  started(sceneId, jsApp(name, "export const name = '" & name & "'", CountingApp))

proc sharedChecks(scene: InterpretedFrameScene) =
  check scene.said == "A1"
  check scene.said == "A2"
  # In the scene's context.
  check scene.jsReady
  check scene.jsKind != sjNone
  check scene.runtimeOf.js.context == scene.js.context
  # globalThis is the scene's.
  check scene.js.eval("globalThis.calls") == "2"

suite "a scene's app runs in the scene's context":
  test "where there is room: a runtime of the scene's own":
    let scene = counting("tests/shared-apps")
    check not scene.jsReady # nothing until it runs
    sharedChecks(scene)
    check scene.jsKind == sjRuntime

    # The context going takes the app with it; it comes back on demand, its
    # module evaluated again.
    cleanupSceneJs(scene)
    check not scene.runtimeOf.ready
    check scene.said == "A1"

    # The app released alone.
    releaseJsAppRuntime(scene.appsByNodeId[scene.appNode])
    check not scene.runtimeOf.ready
    check scene.said == "A1"
    check scene.said == "A2"

    # An idle scene's app is released with its whole context.
    check releaseIdleJsAppRuntimes()
    check not scene.jsReady
    check not scene.runtimeOf.ready
    check scene.said == "A1"
    forgetSceneGraph(scene)

  test "an error names the app's own file, not its module name in the context":
    let scene = started("tests/shared-apps-broken",
      jsApp("Broken", "export const x = 1", "export function get() {\n  throw new Error('boom')\n}\n"))
    logs.setLen(0)
    scene.draw()
    var sawLocation = false
    for entry in logs:
      let line = $entry
      check "#" & $scene.appNode.int & "/" notin line
      if "app.ts:2" in line:
        sawLocation = true
    check sawLocation
    forgetSceneGraph(scene)

  test "on an 8 MB board: a realm in the shared runtime":
    deviceMemoryBytesOverride = 8 * 1024 * 1024 - 64 * 1024
    defer: deviceMemoryBytesOverride = 0
    let first = counting("tests/shared-apps-realm-1")
    let second = counting("tests/shared-apps-realm-2")
    sharedChecks(first)
    sharedChecks(second)
    check first.jsKind == sjRealm
    check second.jsKind == sjRealm
    check first.js.runtime == second.js.runtime
    check first.js.context != second.js.context
    # The other scene's app is untouched by one closing.
    cleanupSceneJs(first)
    check not first.runtimeOf.ready
    check second.runtimeOf.ready
    check second.said == "A3"
    check first.said == "A1"
