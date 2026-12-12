## A scene of nodes when it starts (docs/graph-to-app.md): no runtime runs a
## graph, so it is written as its one app there and then, in memory
## (interpreter.graphAsApp), and runs as that. One the converter cannot write
## does not start, and its error says what in it has no way to be written;
## asked again, it says the same without converting again. A graph that came
## in a list (the browser preview's payload, a board drawn on its plane) is
## written from its own text, whatever its host reads again by its id. That every kind of
## node is written right is test_graph_to_app.nim's; that a graph on a
## frame's disk or in a board's slot is written over there is
## test_stored_graphs.nim's and test_slot_graphs.nim's.

import std/[json, strutils, tables, unittest]
import pixie
import ../interpreter
import ../types

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(): FrameConfig =
  FrameConfig(name: "graph-start", mode: "embedded", width: 32, height: 24, rotate: 0,
    scalingMode: "cover", settings: %*{}, saveAssets: %*false)

proc upload(scenes: JsonNode) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs($scenes, SceneFiles(kind: sfResident))):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

proc renderOnce(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc errors(entries: seq[JsonNode]): seq[string] =
  for entry in entries:
    if "error" in entry{"event"}.getStr().toLowerAscii() or entry.hasKey("error"): result.add $entry

proc flow(a, b: string): JsonNode =
  %*{"id": a & ">" & b, "source": a, "sourceHandle": "next", "target": b, "targetHandle": "prev"}

proc graph(id: string, nodes, edges: JsonNode): JsonNode =
  %*{"id": id, "name": id, "settings": {"refreshInterval": 60, "backgroundColor": "#102030"},
    "fields": [{"name": "bucket", "type": "string", "value": ""}], "nodes": nodes, "edges": edges}

var hostText = ""

proc hostReads(sceneId: SceneId): string {.nimcall, gcsafe.} =
  ## What the browser preview's host reads again by a scene's id: the payload
  ## it was sent, every scene of it (wasm_main.nim).
  {.cast(gcsafe).}: hostText

const
  RenderEvent = """{"id": "render", "type": "event", "data": {"keyword": "render"}}"""
  SetBucket = """{"id": "set", "type": "app", "data": {"keyword": "logic/setAsState",
    "config": {"stateKey": "bucket", "valueString": "x"}}}"""

suite "a graph when it starts":
  test "it is written as its app, and runs as that":
    upload(%*[graph("tests/graph-start/written", %*[parseJson(RenderEvent), parseJson(SetBucket)],
      %*[flow("render", "set")])])
    let store = LogStore()
    let scene = init("tests/graph-start/written".SceneId, testConfig(), storeLogger(store), %*{})
    let s = InterpretedFrameScene(scene)
    check s.appNode.int != 0
    check s.appsByNodeId.len == 1
    let image = renderOnce(scene)
    check scene.state{"bucket"}.getStr() == "x"
    # Nothing drew: the scene's background.
    check image[3, 3] == rgbx(0x10, 0x20, 0x30, 255)
    check errors(store.entries).len == 0

  test "one that cannot be written does not start, and says why, each time":
    # A node whose own output feeds its own input.
    upload(%*[graph("tests/graph-start/refused", %*[parseJson(RenderEvent), parseJson(SetBucket)],
      %*[flow("render", "set"), {"id": "self", "source": "set", "sourceHandle": "fieldOutput", "target": "set",
        "targetHandle": "fieldInput/valueString"}])])
    var said: seq[string]
    for attempt in 0 .. 1:
      try:
        discard init("tests/graph-start/refused".SceneId, testConfig(), storeLogger(LogStore()), %*{})
        said.add ""
      except ValueError as e:
        said.add e.msg
    check said[0].startsWith("Scene tests/graph-start/refused is a node graph that cannot be run as an app: ")
    check said[0].len > "Scene tests/graph-start/refused is a node graph that cannot be run as an app: ".len
    check said[1] == said[0]

  test "code that does not compile is the app's error at its render, logged":
    upload(%*[graph("tests/graph-start/syntax", %*[parseJson(RenderEvent), parseJson(SetBucket),
      {"id": "bad", "type": "code", "data": {"codeJS": "1 +* 2", "codeArgs": [], "codeOutputs": [
        {"name": "value", "type": "string"}]}}],
      %*[flow("render", "set"), {"id": "wire", "source": "bad", "sourceHandle": "fieldOutput", "target": "set",
        "targetHandle": "fieldInput/valueString"}])])
    let store = LogStore()
    let scene = init("tests/graph-start/syntax".SceneId, testConfig(), storeLogger(store), %*{})
    discard renderOnce(scene)
    check errors(store.entries).len > 0
    check scene.state{"bucket"}.getStr() == ""

  test "in a list its host reads again whole, it is written from its own text":
    # The wasm runtime's scenes (sfHost): their apps' files are read again from
    # the payload, which is the list. The converter was handed that list and
    # said the scene has no nodes (the Kitchen sink in CI, 2026-12-10).
    let listed = graph("tests/graph-start/listed", %*[parseJson(RenderEvent),
      parseJson(SetBucket.replace("\"x\"", "\"second\""))], %*[flow("render", "set")])
    hostText = $(%*[graph("tests/graph-start/first", %*[parseJson(RenderEvent), parseJson(SetBucket)],
      %*[flow("render", "set")]), listed])
    sceneFileReader = hostReads
    defer: sceneFileReader = nil
    var uploaded = initTable[SceneId, ExportedInterpretedScene]()
    for id, exported in buildInterpretedScenes(parseInterpretedSceneInputs(hostText, SceneFiles(kind: sfHost))):
      uploaded[id] = exported
    setUploadedInterpretedScenes(uploaded)
    resetInterpretedScenes()
    let store = LogStore()
    let scene = init("tests/graph-start/listed".SceneId, testConfig(), storeLogger(store), %*{})
    check InterpretedFrameScene(scene).appNode.int != 0
    discard renderOnce(scene)
    check scene.state{"bucket"}.getStr() == "second"
    check errors(store.entries).len == 0
    # Read alone, its host's text is the scene (an ESP32's slot): no copy kept.
    check parseInterpretedSceneInput($listed, SceneFiles(kind: sfHost))[0].graphText.len == 0
    check parseInterpretedSceneInputs(hostText, SceneFiles(kind: sfHost))[1].graphText == $listed

  setUploadedInterpretedScenes(initTable[SceneId, ExportedInterpretedScene]())
