## Where a scene's app runs on a board with 8 MB of PSRAM or less
## (js_runtime/runtime.nim): a realm per scene in one shared runtime, and no
## context paid for that nobody uses. Its own process, so the runtime starts
## empty.

import std/[json, tables, unittest]
import pixie
import ../interpreter
import ../js_runtime/runtime
import ../types
import ../utils/memory

proc started(sceneId: string, app: string): InterpretedFrameScene =
  ## A scene that is one app, or with `app` empty a scene with none.
  var scene = %*{"id": sceneId, "name": sceneId, "nodes": [], "edges": [],
    "settings": {"refreshInterval": 60, "backgroundColor": "#000000"}}
  if app.len > 0:
    scene["app"] = %"main"
    scene["apps"] = %*{"main": {"sources": {"app.ts": app, "config.json": $(%*{"name": "main", "category": "data",
      "fields": [], "output": [{"name": "image", "type": "image"}]})}}}
  var uploaded = getUploadedInterpretedScenes()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%*[scene]),
      SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  let config = FrameConfig(width: 8, height: 6, rotate: 0, scalingMode: "cover", saveAssets: %*false)
  let logger = Logger(enabled: true, log: proc(payload: JsonNode) = discard,
    enable: proc() = discard, disable: proc() = discard)
  result = InterpretedFrameScene(interpreter.init(sceneId.SceneId, config, logger, %*{}))
  discard render(result, ExecutionContext(scene: result, event: "render", payload: %*{}, image: newImage(8, 6),
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))

proc saying(sceneId, expression: string): InterpretedFrameScene =
  ## A scene whose app puts `expression` in the state `said` at a render.
  started(sceneId, "export function get(app) {\n  frameos.setState('said', String(" & expression &
    "))\n  return frameos.canvas()\n}\n")

suite "scenes' apps on an 8 MB board":
  setup:
    deviceMemoryBytesOverride = 8 * 1024 * 1024 - 64 * 1024
  teardown:
    deviceMemoryBytesOverride = 0

  test "one scene costs the runtime and the context it was made with":
    let a = saying("tests/rt/a", "(globalThis.mine = 'a')")
    check a.state{"said"}.getStr() == "a"
    check a.jsKind == sjRealm
    check sharedContextsForTest() == 1

    # A scene with no app draws its background and asks for nothing.
    let none = started("tests/rt/none", "")
    check not none.jsReady
    check none.jsKind == sjNone
    check sharedContextsForTest() == 1

    # Another scene is another context in the same runtime.
    let c = saying("tests/rt/c", "typeof mine")
    check c.state{"said"}.getStr() == "undefined"
    check c.jsKind == sjRealm
    check c.js.runtime == a.js.runtime
    check c.js.context != a.js.context
    check sharedContextsForTest() == 2

    # A context a scene had is never another's: its globals were that scene's.
    cleanupSceneJs(a)
    check sharedContextsForTest() == 1
    let b = saying("tests/rt/b", "typeof mine")
    check b.state{"said"}.getStr() == "undefined"
    check sharedContextsForTest() == 2
    check b.js.runtime == c.js.runtime
    for scene in [b, c]:
      cleanupSceneJs(scene)
    check sharedContextsForTest() == 0
