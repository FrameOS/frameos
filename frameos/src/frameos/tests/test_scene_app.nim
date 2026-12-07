## A scene that is one app (docs/scene-apps.md): `"app": "<key>"` and no
## nodes. The runtime runs it with no program (interpreter.runSceneApp), and
## it must draw and log exactly what the same scene written as its graph
## does. docs/scene-app-fixtures.json pins the graph and which scenes are one
## app; every offline sample that could be written so is rendered both ways.

import std/[json, os, sets, strutils, tables, unittest]
import pixie
import ../interpreter
import ../scene_compiler
import ../types
import ../scene_app
import ../utils/memory
import ../js_runtime/app_runtime
import ../cloud/scene_guard

type LogStore = ref object
  entries: seq[JsonNode]

proc storeLogger(store: LogStore): Logger =
  var logger = Logger(enabled: true)
  logger.log = proc(payload: JsonNode) = store.entries.add(payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc testConfig(width = 800, height = 480, debug = false): FrameConfig =
  FrameConfig(name: "scene-app", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: debug, settings: %*{}, saveAssets: %*false)

proc samePixels(a, b: Image): bool =
  if a.width != b.width or a.height != b.height: return false
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a.data[a.dataIndex(x, y)] != b.data[b.dataIndex(x, y)]: return false
  true

proc upload(inputs: seq[FrameSceneInput]) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs): uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

proc renderOnce(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc viaProgram(scene: FrameScene) =
  ## The same instance on the program its three nodes compile to: what a
  ## scene written as that graph runs.
  let s = InterpretedFrameScene(scene)
  s.program = compileScene(s.graph, s.program.profile)
  s.programReady = false

proc appSources(source: string, entry = "app.tsx"): JsonNode =
  %*{"sources": {entry: source,
    "config.json": $(%*{"name": "App", "category": "data", "output": [{"name": "image", "type": "image"}]})}}

proc compact(id, source: string, entry = "app.tsx"): string =
  $(%*[{"id": id, "name": id, "app": "box", "apps": {"box": appSources(source, entry)}}])

const BlueBox = "export function get() { return <div class=\"bg-blue-500 w-full h-full\" /> }"

suite "the app key":
  test "a scene that names its app is that app and what draws it":
    let inputs = parseInterpretedSceneInputs(compact("tests/scene-app/compact", BlueBox),
      SceneFiles(kind: sfResident))
    check inputs.len == 1
    check inputs[0].app == "box"
    check inputs[0].nodes.len == 3
    check inputs[0].edges.len == 2

  test "the key before or after apps, it is the same scene":
    let apps = $appSources(BlueBox)
    for scene in ["""{"id": "x", "app": "box", "apps": {"box": """ & apps & """}}""",
                  """{"id": "x", "apps": {"box": """ & apps & """}, "app": "box"}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].app == "box"
      check inputs[0].nodes.len == 3

  test "an app that is not one of the scene's own is no app":
    for scene in ["""{"id": "x", "app": "render/image"}""",
                  """{"id": "x", "app": "box", "apps": {}}""",
                  """{"id": "x", "app": "box", "apps": {"box": "text"}}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].nodes.len == 0
      check inputs[0].app == ""
      check sceneAppKey(parseJson(scene)) == ""
      check sceneNodes(parseJson(scene)).len == 0

  test "a scene with nodes is its nodes, whatever its app says":
    let text = """{"id": "x", "app": "box", "apps": {"box": {}},
      "nodes": [{"id": "n", "type": "event", "data": {"keyword": "render"}}]}"""
    let scene = parseJson(text)
    check sceneAppKey(scene) == ""
    check sceneNodes(scene).len == 1
    let inputs = parseInterpretedSceneInputs("[" & text & "]", SceneFiles(kind: sfResident))
    check inputs[0].app == ""
    check inputs[0].nodes.len == 1

  test "docs/scene-app-fixtures.json: the graph and which scenes are one app":
    let fixtures = parseJson(readFile("../docs/scene-app-fixtures.json"))
    let graph = parseJson(($fixtures["graph"]).replace("$app", "clockFace"))
    check sceneAppNodes("clockFace") == graph["nodes"]
    check sceneAppEdges() == graph["edges"]
    for item in fixtures["key"]:
      checkpoint item["name"].getStr()
      check sceneAppKey(item["scene"]) == item["app"].getStr()

  test "the cloud's guard reads the app a scene is":
    let scenes = parseJson("""[{"id": "x", "app": "rstpSnapshot", "apps": {"rstpSnapshot": {"sources": {}}}}]""")
    check refusedCloudAppKeyword(scenes) == "rstpSnapshot"

# ---------------------------------------------------------------- no program

proc comparable(entries: seq[JsonNode]): seq[JsonNode] =
  ## A run's log lines without what differs between two runs of anything
  ## (times, memory, the native stack) and the program's own frames in a JS
  ## stack (`<frameos:scene>`: the program is what the direct render has not).
  for entry in entries:
    if entry.kind != JObject: continue
    let copy = entry.copy()
    for key in ["stacktrace", "durationMs", "heapDeltaBytes"]:
      if copy.hasKey(key): copy.delete(key)
    if copy.hasKey("stack"):
      var kept: seq[string]
      for line in copy["stack"].getStr().splitLines():
        if "<frameos:scene>" notin line: kept.add line
      copy["stack"] = %kept.join("\n")
    result.add copy

proc renderBoth(sceneId: string, config: FrameConfig):
    tuple[direct, program: Image, directLog, programLog: seq[JsonNode]] =
  ## The scene rendered as it is (no program), and a second instance of it on
  ## the program of its graph.
  for program in [false, true]:
    let store = LogStore()
    let scene = init(sceneId.SceneId, config, storeLogger(store), %*{})
    check InterpretedFrameScene(scene).program.sceneApp != 0.NodeId
    check InterpretedFrameScene(scene).program.source.len == 0
    if program:
      scene.viaProgram()
      check InterpretedFrameScene(scene).program.source.len > 0
    store.entries.setLen(0)
    let image = renderOnce(scene)
    if program:
      result.program = image
      result.programLog = store.entries
    else:
      result.direct = image
      result.directLog = store.entries

suite "a scene that is one app runs with no program":
  test "it has none, and draws what its graph draws":
    upload(parseInterpretedSceneInputs(compact("tests/scene-app/blue", BlueBox), SceneFiles(kind: sfResident)))
    let both = renderBoth("tests/scene-app/blue", testConfig(32, 24))
    check samePixels(both.direct, both.program)
    check both.direct[5, 5].b > 200

  test "a scene written as that graph keeps its program":
    var graphScene = %*{"id": "tests/scene-app/graph", "name": "Graph", "apps": {"box": appSources(BlueBox)}}
    graphScene["nodes"] = sceneAppNodes("box")
    graphScene["edges"] = sceneAppEdges()
    let inputs = parseInterpretedSceneInputs($(%[graphScene]), SceneFiles(kind: sfResident))
    check inputs[0].app == ""
    upload(inputs)
    let scene = init("tests/scene-app/graph".SceneId, testConfig(32, 24), storeLogger(LogStore()), %*{})
    check InterpretedFrameScene(scene).program.sceneApp == 0.NodeId
    check InterpretedFrameScene(scene).program.source.len > 0
    check renderOnce(scene)[5, 5].b > 200

  test "an app that throws: the same painted error and the same log lines":
    upload(parseInterpretedSceneInputs(compact("tests/scene-app/throws",
      "export function get() { throw new Error('feed returned HTTP 403') }", "app.ts"),
      SceneFiles(kind: sfResident)))
    let both = renderBoth("tests/scene-app/throws", testConfig(64, 48))
    check samePixels(both.direct, both.program)
    check comparable(both.directLog) == comparable(both.programLog)
    check "feed returned HTTP 403" in $both.directLog

  test "the debug profile names the same nodes":
    upload(parseInterpretedSceneInputs(compact("tests/scene-app/profile",
      "export function get() { return <div class=\"bg-red-500 w-full h-full\" /> }"),
      SceneFiles(kind: sfResident)))
    let both = renderBoth("tests/scene-app/profile", testConfig(64, 48, debug = true))
    check samePixels(both.direct, both.program)
    proc profiled(entries: seq[JsonNode]): seq[(int, bool)] =
      for entry in entries:
        if entry{"event"}.getStr() == "interpreter:node:profile":
          result.add (entry["nodeId"].getInt(), entry["dataNode"].getBool())
    check profiled(both.directLog).len == 2
    check profiled(both.directLog) == profiled(both.programLog)

# ---------------------------------------------------------------- the samples

const SamplesDir = "../repo/scenes/samples"
# What reaches the network or the host and so draws differently between two
# renders (test_repo_scenes_differential.nim keeps the full list): a
# bracketing render of the sample skips whatever still disagrees with itself.
let skipTemplates = toHashSet(["Gallery", "Scene store", "Browser",
  "Transit departures (Boston, USA)", "Transit departures (GTFS-Realtime, any country)",
  "Transit departures (London, UK)", "Transit departures (Norway)"])

proc couldBeOneApp(scene: JsonNode): string =
  ## The app of a sample that is written as the graph of one app (a `render`
  ## event, the app with no config of its node, render/image stretched),
  ## "" for any other: the samples this test writes the short way. Only the
  ## test asks; the runtime never looks at a graph's shape.
  let nodes = scene{"nodes"}
  let edges = scene{"edges"}
  if nodes.isNil or nodes.len != 3 or edges.isNil or edges.len != 2: return ""
  var event, image, app = ""
  for node in nodes:
    let data = node{"data"}
    let keyword = data{"keyword"}.getStr()
    let config = data{"config"}
    let bare = config.isNil or (config.kind == JObject and config.len == 0)
    if data.isNil or data.hasKey("cache") or data.hasKey("sources"): return ""
    if node{"type"}.getStr() == "event":
      if keyword != "render" or not bare: return ""
      event = node{"id"}.getStr()
    elif node{"type"}.getStr() != "app":
      return ""
    elif keyword == "render/image":
      # Stretched, and at most the default blend mode spelled out.
      if config.isNil or config.kind != JObject or config{"placement"}.getStr() != "stretch": return ""
      for key, value in config:
        if key != "placement" and not (key == "blendMode" and value.getStr() == "normal"): return ""
      image = node{"id"}.getStr()
    else:
      if not bare or scene{"apps", keyword}.isNil or scene{"apps", keyword}.kind != JObject: return ""
      app = node{"id"}.getStr()
      result = keyword
  if event.len == 0 or image.len == 0 or app.len == 0: return ""
  var flow, value = false
  for edge in edges:
    if edge{"source"}.getStr() == event and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "next" and edge{"targetHandle"}.getStr() == "prev":
      flow = true
    elif edge{"source"}.getStr() == app and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "fieldOutput" and edge{"targetHandle"}.getStr() == "fieldInput/image":
      value = true
  if not (flow and value): return ""

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

suite "the samples":
  test "every offline sample that could be one app draws the same written as one":
    var compared, skipped: seq[string]
    for kind, templateDir in walkDir(SamplesDir):
      if kind != pcDir or not fileExists(templateDir / "scenes.json"): continue
      let templateName = templateDir.splitPath().tail
      if templateName in skipTemplates: continue
      let asWritten = parseJson(readFile(templateDir / "scenes.json"))
      var short = asWritten.copy()
      var ids: seq[string]
      for scene in short:
        let key = couldBeOneApp(scene)
        if key.len == 0: continue
        scene.delete("nodes")
        scene.delete("edges")
        scene["app"] = %key
        ids.add scene["id"].getStr()
      if ids.len == 0: continue
      let graphs = parseInterpretedSceneInputs($asWritten)
      let apps = parseInterpretedSceneInputs($short)
      for id in ids:
        let label = templateName & " / " & id
        var images: array[3, Image]
        for k, inputs in [graphs, apps, graphs]:
          upload(inputs)
          let scene = init(id.SceneId, testConfig(), storeLogger(LogStore()), %*{})
          # The sample as it stands has a program; written as one app, none.
          check (InterpretedFrameScene(scene).program.sceneApp != 0.NodeId) == (k == 1)
          images[k] = renderOnce(scene)
        if not samePixels(images[0], images[2]):
          skipped.add label
          continue
        check samePixels(images[1], images[0])
        if not samePixels(images[1], images[0]):
          echo "  differs: ", label
        compared.add label
    echo "test_scene_app: ", compared.len, " samples compared pixel-exact, ", skipped.len,
      " drew differently from themselves (", skipped.join(", "), ")"
    check compared.len >= 80
