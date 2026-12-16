import std/[json, strutils, tables, unittest]
import pixie

import frameos/js_runtime/runtime
import frameos/interpreter
import frameos/types
import lib/tz

## What a scene's JavaScript context holds beside the apps' own API: the
## time helpers scene code calls by name (`format`, `now`, `parseTs`), in the
## frame's time zone, and the context's lifetime.

type LogStore = ref object
  entries: seq[JsonNode]

proc testLogger(store: LogStore): Logger =
  Logger(
    enabled: true,
    log: proc(payload: JsonNode) = store.entries.add(payload),
    enable: proc() = discard,
    disable: proc() = discard
  )

proc appScene(body: string, config: FrameConfig, store: LogStore): InterpretedFrameScene =
  ## A scene that is one app whose get() runs `body`, started.
  let sceneId = "tests/js-runtime".SceneId
  let source = "export function get(app) {\n" & body & "\n  return frameos.canvas()\n}"
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($(%*[{"id": sceneId.string,
      "name": "code", "app": "main", "nodes": [], "edges": [],
      "settings": {"refreshInterval": 60, "backgroundColor": "#000000"},
      "apps": {"main": {"sources": {"app.ts": source,
        "config.json": $(%*{"name": "App", "category": "data", "output": [{"name": "image", "type": "image"}]})}}}}]),
      SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  InterpretedFrameScene(interpreter.init(sceneId, config, testLogger(store), %*{}))

proc rendered(scene: InterpretedFrameScene): JsonNode =
  ## The scene's state after one render.
  discard render(scene, ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: true,
    image: newImage(4, 3), loopIndex: 0, loopKey: "."))
  scene.state

const Hours = """
  frameos.setState('summer', format(1788076800, "{hour/2}:{minute/2}"))
  frameos.setState('winter', format(1768464000, "{hour/2}:{minute/2}"))"""

suite "js runtime helper seams":
  test "format renders in the scene's configured time zone":
    # A Word clock scene asks `format(now(), "{hour}")`. It must answer in
    # the frame's zone on every platform — the ESP32 has no /etc/localtime,
    # so the old detectSystemTimeZone() fallback rendered UTC there.
    initTimeZone()
    let store = LogStore()
    let scene = appScene(Hours, FrameConfig(width: 4, height: 3, timeZone: "Europe/Brussels"), store)
    # 2026-08-30T08:00:00Z; Brussels is on CEST (UTC+2).
    check scene.rendered["summer"].getStr() == "10:00"
    # 2026-01-15T08:00:00Z; CET (UTC+1) — the DST fold must follow the date.
    check scene.state["winter"].getStr() == "09:00"

    # The ESP32 pushes a changed zone into the same frameConfig every render
    # pass; the running QuickJS context must pick it up without a rebuild.
    scene.frameConfig.timeZone = "America/New_York"
    check scene.rendered["summer"].getStr() == "04:00"

    # A zone chrono has no data for renders as UTC rather than failing the
    # app (an ESP32 whose tz slice has not arrived yet).
    scene.frameConfig.timeZone = "Mars/Olympus_Mons"
    check scene.rendered["summer"].getStr() == "08:00"
    for entry in store.entries:
      check "error" notin entry{"event"}.getStr().toLowerAscii()
    cleanupSceneJs(scene)

  test "format falls back to setJsTimeZone when the frame names no zone":
    initTimeZone()
    setJsTimeZone("Asia/Tokyo")
    let scene = appScene(Hours, FrameConfig(width: 4, height: 3), LogStore())
    check scene.rendered["summer"].getStr() == "17:00"
    cleanupSceneJs(scene)
    setJsTimeZone("")

  test "cleanupSceneJs closes the quickjs runtime":
    var scene = InterpretedFrameScene(id: "tests/js-runtime".SceneId)
    ensureSceneJs(scene)
    check scene.jsReady
    check scene.js.context != nil

    cleanupSceneJs(scene)

    check scene.jsReady == false
    check scene.js.context == nil
