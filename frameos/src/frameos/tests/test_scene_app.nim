## A scene that is one app (scene_compiler.singleApp): its render runs with no
## program (interpreter.runSceneApp), and must draw and log exactly what the
## program its graph compiles to did. Every offline sample of that shape is
## rendered both ways and compared pixel for pixel.

import std/[json, monotimes, os, sets, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../scene_compiler
import ../types
import ../utils/memory
import ../scene_app
import ../cloud/scene_guard
import ../js_runtime/app_runtime
import ../values

proc node(id: int, nodeType: string, data: JsonNode): DiagramNode =
  DiagramNode(id: id.NodeId, nodeType: nodeType, data: data)

proc edge(id, source: int, sourceHandle: string, target: int, targetHandle: string,
    edgeType = "appNodeEdge"): DiagramEdge =
  DiagramEdge(id: id.NodeId, source: source.NodeId, target: target.NodeId,
    sourceHandle: sourceHandle, targetHandle: targetHandle, edgeType: edgeType)

proc oneApp(appData = %*{"keyword": "ui", "config": {}},
    eventData = %*{"keyword": "render"},
    imageData = %*{"keyword": "render/image", "config": {"placement": "stretch"}}):
    tuple[nodes: seq[DiagramNode], edges: seq[DiagramEdge]] =
  (@[node(1, "event", eventData), node(2, "app", appData), node(3, "app", imageData)],
   @[edge(10, 1, "next", 3, "prev"),
     edge(11, 2, "fieldOutput", 3, "fieldInput/image", "codeNodeEdge")])

suite "singleApp":
  test "the three-node shape is one app":
    let (nodes, edges) = oneApp()
    let program = compileScene(nodes, edges)
    check program.sceneApp == 2.NodeId
    check program.sceneImage == 3.NodeId
    check program.source.len == 0
    check program.listens == @["render"]
    check program.wholeFrame
    # Asked for, the same graph is a program.
    let full = compileScene(nodes, edges, asProgram = true)
    check full.sceneApp == 0.NodeId
    check full.source.len > 0
    check full.wholeFrame

  test "any placement or blend of the image node is still one app":
    let (nodes, edges) = oneApp(imageData = %*{"keyword": "render/image",
      "config": {"placement": "cover", "blendMode": "multiply"}})
    check singleApp(sceneGraph(nodes, edges)).app == 2

  test "what is not that shape is a program":
    block: # a cached app
      let (nodes, edges) = oneApp(appData = %*{"keyword": "ui", "cache": {"enabled": true}})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # a cached image node
      let (nodes, edges) = oneApp(imageData = %*{"keyword": "render/image", "cache": {"enabled": true}})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # an event with a filter
      let (nodes, edges) = oneApp(eventData = %*{"keyword": "render", "config": {"label": "x"}})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # another event
      let (nodes, edges) = oneApp(eventData = %*{"keyword": "button"})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # a program app
      let (nodes, edges) = oneApp(appData = %*{"keyword": "data/parseJson"})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # a fourth node
      var (nodes, edges) = oneApp()
      nodes.add node(4, "event", %*{"keyword": "init"})
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # an inline input in place of the app's value
      let (nodes, _) = oneApp()
      let edges = @[edge(10, 1, "next", 3, "prev"),
        edge(11, 2, "code/'x'", 3, "fieldInput/image", "codeNodeEdge")]
      check singleApp(sceneGraph(nodes, edges)).app == 0
    block: # the image node runs on: a flow after it
      var (nodes, edges) = oneApp()
      nodes[1] = node(2, "app", %*{"keyword": "logic/setAsState"})
      edges.add edge(12, 3, "next", 2, "prev")
      check singleApp(sceneGraph(nodes, edges)).app == 0

# ---------------------------------------------------------------- run it both ways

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

proc asProgram(scene: FrameScene) =
  ## The same instance on the program its graph compiles to.
  let s = InterpretedFrameScene(scene)
  s.program = compileScene(s.graph, s.program.profile, asProgram = true)
  s.programReady = false

proc renderBoth(sceneId: SceneId, config: FrameConfig, state = %*{}):
    tuple[direct, program: Image, directLog, programLog: seq[JsonNode]] =
  for viaProgram in [false, true]:
    let store = LogStore()
    let scene = init(sceneId, config, storeLogger(store), state.copy())
    if viaProgram:
      check InterpretedFrameScene(scene).program.sceneApp != 0.NodeId
      scene.asProgram()
    store.entries.setLen(0)
    var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: 0.0)
    let image = render(scene, context).copy()
    if viaProgram:
      result.program = image
      result.programLog = store.entries
    else:
      result.direct = image
      result.directLog = store.entries

proc comparable(entries: seq[JsonNode]): seq[JsonNode] =
  ## A run's log lines without what differs between two runs of anything
  ## (times, memory, the native stack) and the program's own frames in a JS
  ## stack (`<frameos:scene>`: the program is what the direct path has not).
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

proc upload(sceneId: SceneId, exported: ExportedInterpretedScene) =
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  uploaded[sceneId] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()

suite "runSceneApp":
  test "an app that throws: the same painted error and the same log lines":
    let sceneId = "tests/scene-app/throws".SceneId
    let (nodes, edges) = oneApp(appData = %*{"keyword": "feed", "config": {}})
    upload(sceneId, ExportedInterpretedScene(name: "throws",
      backgroundColor: parseHtmlColor("#000000"), refreshInterval: 1.0,
      nodes: nodes, edges: edges,
      apps: %*{"feed": {"sources": {
        "app.ts": "export function get() { throw new Error('feed returned HTTP 403') }",
        "config.json": $(%*{"name": "Feed", "category": "data", "output": [{"name": "image", "type": "image"}]})
      }}}))
    let both = renderBoth(sceneId, testConfig(64, 48))
    if getEnv("SCENE_APP_DEBUG").len > 0:
      echo "direct: ", $(%both.directLog)
      echo "program: ", $(%both.programLog)
    check samePixels(both.direct, both.program)
    check comparable(both.directLog) == comparable(both.programLog)
    check "feed returned HTTP 403" in $both.directLog

  test "the debug profile names the same nodes":
    let sceneId = "tests/scene-app/profile".SceneId
    let (nodes, edges) = oneApp(appData = %*{"keyword": "box", "config": {}})
    upload(sceneId, ExportedInterpretedScene(name: "profile",
      backgroundColor: parseHtmlColor("#000000"), refreshInterval: 1.0,
      nodes: nodes, edges: edges,
      apps: %*{"box": {"sources": {
        "app.tsx": "export function get() { return <div class=\"bg-red-500 w-full h-full\" /> }",
        "config.json": $(%*{"name": "Box", "category": "data", "output": [{"name": "image", "type": "image"}]})
      }}}))
    let both = renderBoth(sceneId, testConfig(64, 48, debug = true))
    check samePixels(both.direct, both.program)
    proc profiled(entries: seq[JsonNode]): seq[(int, bool)] =
      for entry in entries:
        if entry{"event"}.getStr() == "interpreter:node:profile":
          result.add (entry["nodeId"].getInt(), entry["dataNode"].getBool())
    check profiled(both.directLog) == profiled(both.programLog)
    check profiled(both.directLog) == @[(2, true), (3, false)]

suite "the app key":
  let boxApp = $(%*{"sources": {
    "app.tsx": "export function get() { return <div class=\"bg-blue-500 w-full h-full\" /> }",
    "config.json": $(%*{"name": "Box", "category": "data", "output": [{"name": "image", "type": "image"}]})}})
  test "a scene that names its app reads as the graph it stands for":
    let inputs = parseInterpretedSceneInputs("""[{"id": "tests/scene-app/compact", "name": "Compact",
      "app": "box", "apps": {"box": """ & boxApp & """}}]""",
      SceneFiles(kind: sfResident))
    check inputs.len == 1
    check inputs[0].app == "box"
    check inputs[0].nodes.len == 3
    check inputs[0].edges.len == 2
    let graph = sceneGraph(inputs[0].nodes, inputs[0].edges)
    check singleApp(graph).app != 0
    # And it draws what the same scene written as its graph draws.
    var graphScene = parseJson("""{"id": "tests/scene-app/graph", "name": "Graph", "apps": {"box": """ &
      boxApp & """}}""")
    graphScene["nodes"] = sceneAppNodes("box")
    graphScene["edges"] = sceneAppEdges()
    let both = parseInterpretedSceneInputs($(%[graphScene]), SceneFiles(kind: sfResident)) & inputs
    var uploaded = initTable[SceneId, ExportedInterpretedScene]()
    for id, exported in buildInterpretedScenes(both): uploaded[id] = exported
    setUploadedInterpretedScenes(uploaded)
    resetInterpretedScenes()
    var images: seq[Image]
    for id in ["tests/scene-app/graph", "tests/scene-app/compact"]:
      let scene = init(id.SceneId, testConfig(32, 24), storeLogger(LogStore()), %*{})
      var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
        loopIndex: 0, loopKey: ".", nextSleep: 0.0)
      images.add render(scene, context).copy()
    check samePixels(images[0], images[1])
    check images[1][5, 5].b > 200

  test "an app that is not one of the scene's own is no app":
    for scene in ["""{"id": "x", "app": "render/image"}""",
                  """{"id": "x", "app": "box", "apps": {}}""",
                  """{"id": "x", "app": "box", "apps": {"box": "text"}}"""]:
      let inputs = parseInterpretedSceneInputs("[" & scene & "]", SceneFiles(kind: sfResident))
      check inputs[0].nodes.len == 0
      check inputs[0].app == ""
      check sceneAppKey(parseJson(scene)) == ""
      check sceneNodes(parseJson(scene)).len == 0

  test "a scene with nodes is never one app, whatever it says":
    let scene = parseJson("""{"id": "x", "app": "box", "apps": {"box": {}},
      "nodes": [{"id": "n", "type": "event", "data": {"keyword": "render"}}]}""")
    check sceneAppKey(scene) == ""
    check sceneNodes(scene).len == 1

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

suite "fields declared once":
  proc zoneScene(sceneId: string, nodeConfig: JsonNode, wired: bool): FrameScene =
    var nodes = @[node(2, "app", %*{"keyword": "zoneApp", "config": nodeConfig})]
    var edges: seq[DiagramEdge]
    if wired:
      nodes.add node(5, "state", %*{"keyword": "other"})
      edges.add edge(20, 5, "stateOutput", 2, "fieldInput/zone", "codeNodeEdge")
    upload(sceneId.SceneId, ExportedInterpretedScene(name: sceneId,
      backgroundColor: parseHtmlColor("#000000"), refreshInterval: 1.0,
      stateFields: @[StateField(name: "zone", fieldType: "string", value: %"Europe/Tallinn", access: "public"),
                     StateField(name: "other", fieldType: "string", value: %"wired", access: "public")],
      nodes: nodes, edges: edges,
      apps: %*{"zoneApp": {"sources": {
        "app.ts": "export function get(app) { return String(app.config.zone) }",
        "config.json": $(%*{"name": "Zone", "category": "data",
          "fields": [{"name": "zone", "type": "string", "value": "UTC"}],
          "output": [{"name": "text", "type": "string"}]})}}}))
    init(sceneId.SceneId, testConfig(16, 16), storeLogger(LogStore()), %*{})

  proc zoneOf(scene: FrameScene): string =
    let s = InterpretedFrameScene(scene)
    var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
      loopIndex: 0, loopKey: ".", nextSleep: 0.0)
    getDynamicJsApp(s.appsByNodeId[2.NodeId], context).asString()

  test "a field the node neither sets nor wires is the scene's, live":
    let scene = zoneScene("tests/scene-app/fields-own", %*{}, false)
    check zoneOf(scene) == "Europe/Tallinn"
    scene.state["zone"] = %"Asia/Tokyo"
    check zoneOf(scene) == "Asia/Tokyo"

  test "the node's own config wins":
    check zoneOf(zoneScene("tests/scene-app/fields-config", %*{"zone": "America/Lima"}, false)) == "America/Lima"

  test "a wired field is its producer's":
    let scene = zoneScene("tests/scene-app/fields-wired", %*{}, true)
    let s = InterpretedFrameScene(scene)
    setDynamicJsAppField(s.appsByNodeId[2.NodeId], "zone", VString("from the edge"))
    check zoneOf(scene) == "from the edge"

# ---------------------------------------------------------------- the samples

const SamplesDir = "../repo/scenes/samples"
# What reaches the network or the host and so draws differently between two
# renders (test_repo_scenes_differential.nim keeps the full list): a
# bracketing render of the program skips whatever still disagrees with itself.
let skipTemplates = toHashSet(["Gallery", "Scene store", "Browser",
  # live departures that move between two renders (TfL answers with no key;
  # test_repo_scenes_differential.nim's `transitBoard`)
  "Transit departures (Boston, USA)", "Transit departures (GTFS-Realtime, any country)",
  "Transit departures (London, UK)", "Transit departures (Norway)"])

putEnv("FRAMEOS_E2E_FIXED_EPOCH", "1767225600")
availableRenderBytesOverride = 8 * 1024 * 1024
refreshDecodeBudget()

suite "the samples":
  test "every offline sample that is one app draws the same without a program":
    var compared, skipped: seq[string]
    var directTime, programTime: Duration
    for kind, templateDir in walkDir(SamplesDir):
      if kind != pcDir or not fileExists(templateDir / "scenes.json"): continue
      let templateName = templateDir.splitPath().tail
      if templateName in skipTemplates: continue
      let inputs = parseInterpretedSceneInputs(readFile(templateDir / "scenes.json"))
      var uploaded = initTable[SceneId, ExportedInterpretedScene]()
      for id, exported in buildInterpretedScenes(inputs):
        uploaded[id] = exported
      setUploadedInterpretedScenes(uploaded)
      resetInterpretedScenes()
      for sceneInput in inputs:
        if singleApp(sceneGraph(sceneInput.nodes, sceneInput.edges)).app == 0:
          continue
        let label = templateName & " / " & sceneInput.name
        var images: array[3, Image]
        for k, viaProgram in [true, false, true]:
          let scene = init(sceneInput.id, testConfig(), storeLogger(LogStore()), %*{})
          if viaProgram: scene.asProgram()
          var context = ExecutionContext(scene: scene, event: "render", payload: %*{},
            hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: 0.0)
          let started = getMonoTime()
          images[k] = render(scene, context).copy()
          if k == 1: directTime += getMonoTime() - started
          elif k == 2: programTime += getMonoTime() - started
        if not samePixels(images[0], images[2]):
          skipped.add label
          continue
        check samePixels(images[1], images[0])
        if not samePixels(images[1], images[0]):
          echo "  differs: ", label
        compared.add label
    echo "test_scene_app: ", compared.len, " samples compared pixel-exact, ", skipped.len,
      " drew differently twice through the program (", skipped.join(", "), "); first render ",
      directTime.inMilliseconds, " ms without a program, ", programTime.inMilliseconds, " ms with"
    check compared.len >= 60
